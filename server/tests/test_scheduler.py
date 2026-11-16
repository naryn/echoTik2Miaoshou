"""选品每日队列调度器单测。"""

from datetime import datetime
from zoneinfo import ZoneInfo

from app.services.scheduler import next_run_time


def _dt(hour: int, minute: int = 0) -> datetime:
    return datetime(2026, 11, 13, hour, minute, 0, tzinfo=ZoneInfo("Asia/Shanghai"))


def test_next_run_time_before_scheduled_hour():
    """未到整点时，下一次为当天同一整点。"""
    now = _dt(6, 30)
    target = next_run_time(now, 8, "Asia/Shanghai")
    assert target == _dt(8, 0)


def test_next_run_time_after_scheduled_hour_rolls_to_next_day():
    """已过整点时，顺延到次日同一整点。"""
    now = _dt(9, 15)
    target = next_run_time(now, 8, "Asia/Shanghai")
    assert target == datetime(2026, 11, 14, 8, 0, 0, tzinfo=ZoneInfo("Asia/Shanghai"))


def test_next_run_time_exactly_at_hour_rolls_to_next_day():
    """恰在整点时也算已过，避免死循环。"""
    now = _dt(8, 0)
    target = next_run_time(now, 8, "Asia/Shanghai")
    assert target == datetime(2026, 11, 14, 8, 0, 0, tzinfo=ZoneInfo("Asia/Shanghai"))


def test_next_run_time_handles_cross_timezone():
    """不同时区换算到本地整点。"""
    now = datetime(2026, 11, 13, 23, 30, 0, tzinfo=ZoneInfo("UTC"))  # 北京 11-14 07:30
    target = next_run_time(now, 8, "Asia/Shanghai")
    assert target == datetime(2026, 11, 14, 8, 0, 0, tzinfo=ZoneInfo("Asia/Shanghai"))
