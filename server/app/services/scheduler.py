"""选品每日队列定时调度：后台线程在每个本地时区的指定整点自动生成当日队列。

只负责「定时自动跑」，不处理信号采集。手动触发仍走 POST /v1/selection/queue/generate。
"""

import logging
import threading
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from app.config import SELECTION_QUEUE_HOUR, SELECTION_QUEUE_TZ
from app.db import SessionLocal
from app.models import CollectorClient
from app.services import selection_service

logger = logging.getLogger(__name__)


def next_run_time(now: datetime, hour: int, tz_name: str) -> datetime:
    """计算下一次调度时间：本地时区 `hour` 点整；若已过则顺延到次日同一时刻。

    :param now: 当前时间（任意时区的 aware datetime）
    :param hour: 目标整点（0-23）
    :param tz_name: 本地时区名（IANA，如 Asia/Shanghai）
    """
    tz = ZoneInfo(tz_name)
    local = now.astimezone(tz)
    target = local.replace(hour=hour, minute=0, second=0, microsecond=0)
    if target <= local:
        target += timedelta(days=1)
    return target


def run_daily_queue() -> dict:
    """为所有活跃客户端生成当日队列（逐客户端跑，单个失败不影响其余）。"""
    today = datetime.now(ZoneInfo(SELECTION_QUEUE_TZ)).strftime("%Y-%m-%d")
    db = SessionLocal()
    generated: list[str] = []
    failed: list[str] = []
    try:
        client_ids = [
            row[0]
            for row in db.query(CollectorClient.client_id)
            .filter(CollectorClient.status == "ACTIVE")
            .all()
        ]
        for cid in client_ids:
            try:
                selection_service.generate_daily_queue(db, cid, today)
                generated.append(cid)
            except Exception:
                logger.exception("选品队列生成失败 client_id=%s", cid)
                db.rollback()
                failed.append(cid)
    finally:
        db.close()
    return {"queue_date": today, "generated": len(generated), "failed": len(failed)}


def start_queue_scheduler() -> threading.Thread:
    """启动守护线程，按 SELECTION_QUEUE_HOUR / SELECTION_QUEUE_TZ 每日自动跑队列。"""
    def _loop() -> None:
        while True:
            now = datetime.now(ZoneInfo(SELECTION_QUEUE_TZ))
            target = next_run_time(now, SELECTION_QUEUE_HOUR, SELECTION_QUEUE_TZ)
            seconds = max(0.0, (target - now).total_seconds())
            time.sleep(seconds)
            try:
                result = run_daily_queue()
                logger.info("选品每日队列已生成：%s", result)
            except Exception:
                logger.exception("选品每日队列调度异常")

    thread = threading.Thread(target=_loop, name="selection-queue-scheduler", daemon=True)
    thread.start()
    return thread
