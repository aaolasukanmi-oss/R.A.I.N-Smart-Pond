from sqlalchemy import text
from sqlalchemy.engine import Engine


def upgrade_sqlite_schema(engine: Engine) -> None:
    if engine.dialect.name != "sqlite":
        return

    with engine.begin() as connection:
        users_columns = {
            row[1] for row in connection.execute(text("PRAGMA table_info(users)"))
        }
        if "full_name" not in users_columns:
            connection.execute(text("ALTER TABLE users ADD COLUMN full_name VARCHAR"))
        if "email" not in users_columns:
            connection.execute(text("ALTER TABLE users ADD COLUMN email VARCHAR"))

        system_columns = {
            row[1] for row in connection.execute(text("PRAGMA table_info(monitoring_systems)"))
        }
        if "farm_id" not in system_columns:
            connection.execute(text("ALTER TABLE monitoring_systems ADD COLUMN farm_id INTEGER"))
            first_farm_id = connection.execute(text("SELECT id FROM farms ORDER BY id LIMIT 1")).scalar()
            if first_farm_id is not None:
                connection.execute(
                    text("UPDATE monitoring_systems SET farm_id = :farm_id WHERE farm_id IS NULL"),
                    {"farm_id": first_farm_id},
                )