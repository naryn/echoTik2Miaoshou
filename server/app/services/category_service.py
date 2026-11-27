"""类目映射：FastMoss 类目树同步 + TK 类目 → FastMoss 二级 cid 映射。

阶段 0 实测结论：FastMoss `categoryInfo` 只有一级/二级 `c_code`，没有三级 id。
因此映射只做到二级：用 TK 的二级类目名匹配 FastMoss 二级 cid，榜单结果再按
商品自带的 `all_category_name[2]` 过滤三级名称。
"""

from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.models import Category, CategoryMapping
from app.services.market_service import normalize_market_text

# 名称模糊匹配阈值（token Jaccard）
FUZZY_JACCARD = 0.8

# 映射层级对应的置信度
MATCH_CONFIDENCE = {"2": 1.0, "1": 0.6, "unmatched": 0.0}

# TikTok 与 FastMoss 分类体系对同类目的命名差异（TK 名 → FastMoss 名）。
# 两者都是中文但用词不同，字面 Jaccard 达不到阈值，需显式对齐。
CATEGORY_NAME_ALIASES = {
    "家居用品": "居家日用",
    "节日和派对用品": "节庆及派对用品",
    "家居收纳用品": "家居收纳",
    "家装": "装饰",
}


def _alias_name(name: str) -> str:
    """把 TK 类目名替换为 FastMoss 的等价写法，未配置的保持原样。"""
    text = normalize_market_text(name)
    for tk_name, fastmoss_name in CATEGORY_NAME_ALIASES.items():
        if text == normalize_market_text(tk_name):
            return fastmoss_name
    return name


def _tokens(name: str) -> set[str]:
    """把归一化名称切成 token 集合（中文按字，空格分隔按词）。"""
    text = normalize_market_text(name)
    if not text:
        return set()
    tokens: set[str] = set()
    for part in text.split(" "):
        if not part:
            continue
        # 中文没有空格分词，按字拆开更利于模糊匹配
        if all("\u4e00" <= ch <= "\u9fff" for ch in part):
            tokens.update(part)
        else:
            tokens.add(part)
    return tokens


def _name_similarity(left: str, right: str) -> float:
    """名称相似度：归一化后完全相等为 1，否则取 token Jaccard。"""
    a = normalize_market_text(left)
    b = normalize_market_text(right)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    ta, tb = _tokens(a), _tokens(b)
    if not ta or not tb:
        return 0.0
    return len(ta & tb) / len(ta | tb)


def sync_categories(db: Session, region: str, items: list[dict]) -> dict:
    """同步 FastMoss 类目树（一级/二级）。

    兼容多种字段名：`c_code/cid/id`、`c_name/name`、`parent_cid/parent_id`、
    `level`。重复同步按 (source, region, external_category_id) 覆盖更新。
    """
    upserted = 0
    for item in items or []:
        code = str(item.get("c_code") or item.get("cid") or item.get("id") or "").strip()
        name = str(item.get("c_name") or item.get("name") or "").strip()
        if not code or not name:
            continue
        parent = item.get("parent_cid") or item.get("parent_id")
        parent_text = str(parent).strip() if parent not in (None, "", "0") else ""
        level = item.get("level")
        if not isinstance(level, int) or level <= 0:
            level = 2 if parent_text else 1

        category = db.execute(
            select(Category).where(
                Category.source == "fastmoss",
                Category.region == region,
                Category.external_category_id == code,
            )
        ).scalar_one_or_none()
        if category is None:
            category = Category(
                source="fastmoss",
                region=region,
                external_category_id=code,
            )
            db.add(category)
        category.parent_id = parent_text or None
        category.name = name[:256]
        category.level = level
        category.name_slug = normalize_market_text(name)[:256]
        upserted += 1

    db.commit()
    return {"upserted": upserted, "region": region}


def _fastmoss_tree(db: Session, region: str) -> tuple[list[Category], dict[str, list[Category]]]:
    """返回 FastMoss 一级类目与 parent_cid → 二级类目列表。"""
    rows = list(
        db.execute(
            select(Category).where(Category.source == "fastmoss", Category.region == region)
        ).scalars().all()
    )
    level1 = [row for row in rows if row.level == 1 or not row.parent_id]
    children: dict[str, list[Category]] = {}
    for row in rows:
        if row.parent_id:
            children.setdefault(row.parent_id, []).append(row)
    return level1, children


def _best_match(name: str, candidates: list[Category]) -> tuple[Category | None, float]:
    """在一组候选里按名称找最佳匹配（精确优先，其次模糊）。"""
    if not name or not candidates:
        return None, 0.0
    best: Category | None = None
    best_score = 0.0
    for candidate in candidates:
        score = _name_similarity(name, candidate.name)
        if score > best_score:
            best, best_score = candidate, score
    if best_score >= 1.0:
        return best, 1.0
    if best_score >= FUZZY_JACCARD:
        return best, round(best_score, 4)
    return None, 0.0


def resolve_mapping(
    db: Session,
    region: str,
    *,
    l1_name: str = "",
    l2_name: str = "",
) -> dict:
    """把 TK 一级/二级名称解析为 FastMoss 一级/二级 cid。

    :return: {fastmoss_l1_cid, fastmoss_l2_cid, match_level, confidence}
    """
    level1, children = _fastmoss_tree(db, region)
    matched_l1, confidence = _best_match(_alias_name(l1_name), level1)
    candidates = children.get(matched_l1.external_category_id, []) if matched_l1 else []
    if not candidates:
        # 一级未命中时退化为全局二级名称匹配，避免跨语言一级名不一致导致完全失配
        candidates = [row for rows in children.values() for row in rows]

    matched_l2, l2_confidence = _best_match(_alias_name(l2_name), candidates)
    if matched_l2 is not None:
        return {
            "fastmoss_l1_cid": matched_l2.parent_id or (matched_l1.external_category_id if matched_l1 else None),
            "fastmoss_l2_cid": matched_l2.external_category_id,
            "match_level": "2",
            "confidence": round(l2_confidence, 4),
        }
    if matched_l1 is not None:
        return {
            "fastmoss_l1_cid": matched_l1.external_category_id,
            "fastmoss_l2_cid": None,
            "match_level": "1",
            "confidence": round(confidence * MATCH_CONFIDENCE["1"], 4),
        }
    return {
        "fastmoss_l1_cid": None,
        "fastmoss_l2_cid": None,
        "match_level": "unmatched",
        "confidence": 0.0,
    }


def _mapping_key(l1_name: str, l2_name: str, l3_name: str) -> str:
    """TK 类目稳定键：三级名归一化，缺失时向上归级。"""
    for name in (l3_name, l2_name, l1_name):
        key = normalize_market_text(name)
        if key:
            return key[:384]
    return ""


def build_mappings(db: Session, region: str, groups: list[dict]) -> list[dict]:
    """为一批 TK 类目生成/更新 FastMoss 映射。

    :param groups: [{tk_l1_name, tk_l2_name, tk_l3_name}]
    :return: 带映射字段的分组列表（保持入参顺序）
    """
    results: list[dict] = []
    for group in groups:
        l1_name = group.get("tk_l1_name") or group.get("level1_cate_name") or ""
        l2_name = group.get("tk_l2_name") or group.get("level2_cate_name") or ""
        l3_name = group.get("tk_l3_name") or group.get("level3_cate_name") or ""
        key = _mapping_key(l1_name, l2_name, l3_name)
        if not key:
            results.append({**group, "match_level": "unmatched", "confidence": 0.0})
            continue

        existing = db.execute(
            select(CategoryMapping).where(
                CategoryMapping.source == "tiktok",
                CategoryMapping.region == region,
                CategoryMapping.tk_category_key == key,
            )
        ).scalar_one_or_none()

        if existing is not None and existing.status == "manual":
            # 人工指定的映射优先，自动流程不覆盖
            resolved = {
                "fastmoss_l1_cid": existing.fastmoss_l1_cid,
                "fastmoss_l2_cid": existing.fastmoss_l2_cid,
                "match_level": existing.match_level,
                "confidence": existing.confidence,
            }
        else:
            resolved = resolve_mapping(db, region, l1_name=l1_name, l2_name=l2_name)
            if existing is None:
                existing = CategoryMapping(
                    source="tiktok",
                    region=region,
                    tk_category_key=key,
                )
                db.add(existing)
            existing.tk_l1_name = (l1_name or "")[:256]
            existing.tk_l2_name = (l2_name or "")[:256]
            existing.tk_l3_name = (l3_name or "")[:256]
            existing.fastmoss_l1_cid = resolved["fastmoss_l1_cid"]
            existing.fastmoss_l2_cid = resolved["fastmoss_l2_cid"]
            existing.match_level = resolved["match_level"]
            existing.confidence = resolved["confidence"]
            existing.status = "auto" if resolved["match_level"] != "unmatched" else "unmatched"

        results.append(
            {
                **group,
                "tk_category_key": key,
                "fastmoss_l1_cid": resolved["fastmoss_l1_cid"],
                "fastmoss_l2_cid": resolved["fastmoss_l2_cid"],
                "match_level": resolved["match_level"],
                "confidence": resolved["confidence"],
            }
        )

    db.commit()
    return results


def list_mappings(db: Session, region: str, status: str | None = None) -> list[CategoryMapping]:
    """查询映射表（可按状态过滤），用于页面展示未匹配清单。"""
    stmt = select(CategoryMapping).where(
        CategoryMapping.source == "tiktok", CategoryMapping.region == region
    )
    if status:
        stmt = stmt.where(CategoryMapping.status == status)
    stmt = stmt.order_by(CategoryMapping.updated_at.desc())
    return list(db.execute(stmt).scalars().all())


def manual_mapping(
    db: Session,
    region: str,
    *,
    tk_l1_name: str,
    tk_l2_name: str,
    tk_l3_name: str,
    fastmoss_l1_cid: str | None,
    fastmoss_l2_cid: str | None,
) -> CategoryMapping:
    """人工指定映射；后续自动流程不覆盖 status=manual。"""
    key = _mapping_key(tk_l1_name, tk_l2_name, tk_l3_name)
    mapping = db.execute(
        select(CategoryMapping).where(
            CategoryMapping.source == "tiktok",
            CategoryMapping.region == region,
            CategoryMapping.tk_category_key == key,
        )
    ).scalar_one_or_none()
    if mapping is None:
        mapping = CategoryMapping(source="tiktok", region=region, tk_category_key=key)
        db.add(mapping)
    mapping.tk_l1_name = (tk_l1_name or "")[:256]
    mapping.tk_l2_name = (tk_l2_name or "")[:256]
    mapping.tk_l3_name = (tk_l3_name or "")[:256]
    mapping.fastmoss_l1_cid = fastmoss_l1_cid
    mapping.fastmoss_l2_cid = fastmoss_l2_cid
    mapping.match_level = "2" if fastmoss_l2_cid else ("1" if fastmoss_l1_cid else "unmatched")
    mapping.confidence = 1.0 if mapping.match_level == "2" else 0.6
    mapping.status = "manual" if mapping.match_level != "unmatched" else "unmatched"
    db.commit()
    db.refresh(mapping)
    return mapping


def clear_fastmoss_categories(db: Session, region: str) -> int:
    """清空某站点 FastMoss 类目树（重新同步前调用，避免旧数据残留）。"""
    result = db.execute(
        delete(Category).where(Category.source == "fastmoss", Category.region == region)
    )
    db.commit()
    return int(result.rowcount or 0)
