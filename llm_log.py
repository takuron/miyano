import datetime
import sys
from pathlib import Path

LOG_FILE = Path(__file__).resolve().with_name("llm_log.txt")


def main() -> None:
    """将一条开发摘要追加到仓库根目录的 llm_log.txt。"""
    if len(sys.argv) != 2:
        print('用法：python3 llm_log.py "单行变更摘要"', file=sys.stderr)
        sys.exit(1)

    log_message = sys.argv[1]
    if not log_message.strip() or log_message.splitlines() != [log_message]:
        print("变更摘要不能为空或包含换行。", file=sys.stderr)
        sys.exit(1)

    # 保留本地时区，便于对照不同开发环境的记录。
    timestamp = datetime.datetime.now().astimezone().isoformat(timespec="seconds")
    formatted_log = f"[{timestamp}] {log_message.strip()}"

    try:
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(formatted_log + "\n")
    except OSError as e:
        print(f"写入 {LOG_FILE.name} 失败：{e}", file=sys.stderr)
        sys.exit(1)
    print(f"已追加到 {LOG_FILE.name}：{formatted_log}")


if __name__ == "__main__":
    main()
