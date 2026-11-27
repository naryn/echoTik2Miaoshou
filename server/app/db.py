"""数据库引擎与会话管理（SQLite + SQLAlchemy 2.x 同步模式）。"""

import os

from sqlalchemy import create_engine, event, inspect, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from app.config import DATABASE_URL


def _ensure_data_dir(url: str) -> None:
    """确保 SQLite 文件所在目录存在。"""
    if url.startswith("sqlite:///"):
        path = url[len("sqlite:///"):]
        directory = os.path.dirname(path)
        if directory:
            os.makedirs(directory, exist_ok=True)


_ensure_data_dir(DATABASE_URL)

# check_same_thread=False 供 FastAPI 多线程依赖使用；WAL + busy_timeout 降低写锁冲突
engine = create_engine(
    DATABASE_URL,
    connect_args={"check_same_thread": False, "timeout": 30},
)


@event.listens_for(engine, "connect")
def _set_sqlite_pragma(dbapi_conn, _record):
    """为每个 SQLite 连接启用外键约束与 WAL 模式。"""
    cursor = dbapi_conn.cursor()
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA busy_timeout=30000")
    cursor.close()


SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)


def get_db():
    """FastAPI 依赖：提供请求级数据库会话并保证关闭。"""
    db: Session = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _ensure_source_platform_column(table_name: str, index_name: str | None = None) -> None:
    """为已存在的旧表补充 source_platform 列（SQLite 无迁移框架，幂等执行）。

    通过 inspector 判断列是否已存在；若并发/重复 ALTER 触发
    duplicate column name 错误则忽略，保证 init_db 可反复调用。

    :param table_name: 目标表名（内部常量，非用户输入）
    :param index_name: 需要同步创建的索引名（可选）
    """
    inspector = inspect(engine)
    if table_name not in inspector.get_table_names():
        return
    existing = {col["name"] for col in inspector.get_columns(table_name)}
    if "source_platform" not in existing:
        try:
            with engine.begin() as conn:
                conn.execute(
                    text(
                        f"ALTER TABLE {table_name} ADD COLUMN "
                        "source_platform VARCHAR(16) NOT NULL DEFAULT 'ECHOTIK'"
                    )
                )
        except OperationalError as exc:
            if "duplicate column name" not in str(exc).lower():
                raise
    if index_name:
        with engine.begin() as conn:
            conn.execute(
                text(f"CREATE INDEX IF NOT EXISTS {index_name} ON {table_name} (source_platform)")
            )


def _ensure_auth_user_session_columns() -> None:
    """为旧库 auth_users 补充单设备登录会话字段（SQLite 无迁移框架，幂等执行）。"""
    inspector = inspect(engine)
    if "auth_users" not in inspector.get_table_names():
        return
    existing = {col["name"] for col in inspector.get_columns("auth_users")}
    additions = {
        "active_device_id": "VARCHAR(64)",
        "active_session_id": "VARCHAR(128)",
        "session_started_at": "DATETIME",
    }
    with engine.begin() as conn:
        for column, ddl in additions.items():
            if column in existing:
                continue
            try:
                conn.execute(text(f"ALTER TABLE auth_users ADD COLUMN {column} {ddl}"))
            except OperationalError as exc:
                if "duplicate column name" not in str(exc).lower():
                    raise


def _ensure_candidate_backfilled_column() -> None:
    """为旧库 candidate_products 补充 backfilled 列（SQLite 无迁移框架，幂等执行）。"""
    inspector = inspect(engine)
    if "candidate_products" not in inspector.get_table_names():
        return
    existing = {col["name"] for col in inspector.get_columns("candidate_products")}
    if "backfilled" in existing:
        return
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "ALTER TABLE candidate_products ADD COLUMN "
                    "backfilled BOOLEAN NOT NULL DEFAULT 0"
                )
            )
    except OperationalError as exc:
        if "duplicate column name" not in str(exc).lower():
            raise


def _ensure_watchlist_shop_seller_type() -> None:
    """为旧库 watchlist_shops 补充 seller_type 列（1 本土 / 2 跨境，默认跨境）。"""
    inspector = inspect(engine)
    if "watchlist_shops" not in inspector.get_table_names():
        return
    existing = {col["name"] for col in inspector.get_columns("watchlist_shops")}
    if "seller_type" in existing:
        return
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "ALTER TABLE watchlist_shops ADD COLUMN "
                    "seller_type INTEGER NOT NULL DEFAULT 2"
                )
            )
    except OperationalError as exc:
        if "duplicate column name" not in str(exc).lower():
            raise


def _backfill_product_seller_type() -> None:
    """把历史商品 raw_excerpt.seller_type 回填到 products.seller_type（幂等）。"""
    inspector = inspect(engine)
    if "products" not in inspector.get_table_names():
        return
    columns = {col["name"] for col in inspector.get_columns("products")}
    if "seller_type" not in columns or "raw_excerpt" not in columns:
        return
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "UPDATE products SET seller_type = "
                    "CAST(json_extract(raw_excerpt, '$.seller_type') AS INTEGER) "
                    "WHERE seller_type = 0 AND raw_excerpt IS NOT NULL "
                    "AND CAST(json_extract(raw_excerpt, '$.seller_type') AS INTEGER) IN (1, 2, 3)"
                )
            )
    except OperationalError:
        # 旧版 SQLite 未启用 JSON1 时忽略；新数据仍会正常写入 seller_type
        return


def _ensure_columns(table_name: str, additions: dict[str, str]) -> None:
    """为已存在的旧表幂等补列；表不存在或列已存在则跳过。"""
    inspector = inspect(engine)
    if table_name not in inspector.get_table_names():
        return
    existing = {col["name"] for col in inspector.get_columns(table_name)}
    with engine.begin() as conn:
        for column, ddl in additions.items():
            if column in existing:
                continue
            try:
                conn.execute(text(f"ALTER TABLE {table_name} ADD COLUMN {column} {ddl}"))
            except OperationalError as exc:
                if "duplicate column name" not in str(exc).lower():
                    raise


def _ensure_index(index_name: str, table_name: str, columns: str) -> None:
    """为已存在的旧表幂等补索引（create_all 不会给旧表补索引）。"""
    inspector = inspect(engine)
    if table_name not in inspector.get_table_names():
        return
    with engine.begin() as conn:
        conn.execute(
            text(f"CREATE INDEX IF NOT EXISTS {index_name} ON {table_name} ({columns})")
        )


def init_db() -> None:
    """创建全部数据表并对旧库做兼容迁移（幂等，可重复调用）。"""
    from app.models import Base

    Base.metadata.create_all(bind=engine)
    # 历史库无 source_platform 列：ALTER 回填默认值 ECHOTIK
    _ensure_source_platform_column("rank_snapshots", "ix_rank_snapshots_source_platform")
    _ensure_source_platform_column("collection_batches")
    _ensure_source_platform_column("ranking_presets", "ix_ranking_presets_source_platform")
    _ensure_watchlist_shop_seller_type()
    _ensure_columns("products", {"seller_type": "INTEGER NOT NULL DEFAULT 0"})
    _backfill_product_seller_type()
    # 店铺库：旧库缺列时补齐（新库由 create_all 直接建全）
    _ensure_columns(
        "shop_library",
        {
            "shop_avatar": "TEXT NOT NULL DEFAULT ''",
            "region": "VARCHAR(16) NOT NULL DEFAULT ''",
            "seller_type": "INTEGER NOT NULL DEFAULT 0",
            "source": "VARCHAR(16) NOT NULL DEFAULT 'fastmoss'",
            "updated_at": "DATETIME",
        },
    )
    _ensure_auth_user_session_columns()
    _ensure_candidate_backfilled_column()
    # 选品 2.0：类目树路径、榜单采集口径与候选市场匹配字段
    _ensure_columns("categories", {"path": "VARCHAR(512) NOT NULL DEFAULT ''"})
    _ensure_columns(
        "rank_snapshots",
        {
            "date_type": "INTEGER NOT NULL DEFAULT -1",
            "d_type": "INTEGER NOT NULL DEFAULT 28",
            "l1_cid": "VARCHAR(64)",
            "l2_cid": "VARCHAR(64)",
            "category_level": "INTEGER",
            "category_name": "VARCHAR(256) NOT NULL DEFAULT ''",
        },
    )
    _ensure_index(
        "ix_rank_snapshots_client_type_date",
        "rank_snapshots",
        "client_id, ranking_type, date_type",
    )
    _ensure_columns(
        "candidate_products",
        {
            "category_path": "VARCHAR(512) NOT NULL DEFAULT ''",
            "category_match_level": "VARCHAR(16) NOT NULL DEFAULT ''",
            "market_match_json": "JSON",
            "coarse_score": "FLOAT",
            "final_score": "FLOAT",
        },
    )
    _ensure_candidate_unique_with_source()


def _drop_named_indexes(conn, table_name: str) -> None:
    """删除表上所有具名索引（保留 sqlite_autoindex_*）。"""
    rows = conn.exec_driver_sql(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name=? "
        "AND name NOT LIKE 'sqlite_autoindex%'",
        (table_name,),
    ).fetchall()
    for (name,) in rows:
        conn.exec_driver_sql(f'DROP INDEX IF EXISTS "{name}"')


def _recover_candidate_table(conn) -> None:
    """修复上次重建中断留下的 candidate_products_legacy 残留。"""
    names = {
        row[0]
        for row in conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type='table'"
        ).fetchall()
    }
    if "candidate_products_legacy" not in names:
        return
    if "candidate_products" in names:
        count = conn.exec_driver_sql("SELECT COUNT(*) FROM candidate_products").scalar() or 0
        if count:
            conn.exec_driver_sql("DROP TABLE candidate_products_legacy")
            return
        conn.exec_driver_sql("DROP TABLE candidate_products")
    conn.exec_driver_sql(
        "ALTER TABLE candidate_products_legacy RENAME TO candidate_products"
    )


def _ensure_candidate_unique_with_source() -> None:
    """把 candidate_products 唯一键扩为 (client_id, product_id, queue_date, source)。

    同一商品允许同时出现在榜单表与店铺表，唯一键必须带 source。SQLite 无法直接
    修改表级 UNIQUE，旧库需重建表；新库建表时已带唯一索引，因此可重复执行。
    注意 SQLite 的 DDL 会逐条提交，重建步骤需能在中断后自愈。
    """
    if "candidate_products" not in inspect(engine).get_table_names() and (
        "candidate_products_legacy"
        not in inspect(engine).get_table_names()
    ):
        return

    with engine.begin() as conn:
        _recover_candidate_table(conn)

    if "candidate_products" not in inspect(engine).get_table_names():
        return
    index_names = {index["name"] for index in inspect(engine).get_indexes("candidate_products")}
    if "uq_candidate_client_product_date_source" in index_names:
        return

    from app.models import CandidateProduct

    columns = ", ".join(column.name for column in CandidateProduct.__table__.columns)
    with engine.begin() as conn:
        conn.exec_driver_sql(
            "ALTER TABLE candidate_products RENAME TO candidate_products_legacy"
        )
        # 旧表的具名索引会随重命名保留，先清掉避免新表建同名索引失败
        _drop_named_indexes(conn, "candidate_products_legacy")
        CandidateProduct.__table__.create(bind=conn)
        conn.exec_driver_sql(
            f"INSERT INTO candidate_products ({columns}) "
            f"SELECT {columns} FROM candidate_products_legacy"
        )
        conn.exec_driver_sql("DROP TABLE candidate_products_legacy")
