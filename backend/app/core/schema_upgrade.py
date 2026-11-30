from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine


SCHEMA_ADDITIONS = {
    "users": {
        "full_name": "VARCHAR",
        "email": "VARCHAR",
    },
    "monitoring_systems": {
        "farm_id": "INTEGER",
    },
    "fish_reference_ranges": {
        "safe_min": "FLOAT",
        "safe_max": "FLOAT",
        "warning_min": "FLOAT",
        "warning_max": "FLOAT",
        "reference_text": "TEXT",
        "design_note": "TEXT",
        "reason_warning": "TEXT",
        "reason_danger": "TEXT",
        "suggested_action": "TEXT",
        "sources": "JSON",
        "profile_status": "VARCHAR",
        "reference_values_pending": "BOOLEAN NOT NULL DEFAULT FALSE",
    },
}


def upgrade_sqlite_schema(engine: Engine) -> None:
    inspector = inspect(engine)
    tables = set(inspector.get_table_names())

    with engine.begin() as connection:
        for table_name, additions in SCHEMA_ADDITIONS.items():
            if table_name not in tables:
                continue
            existing_columns = {
                column["name"] for column in inspector.get_columns(table_name)
            }
            for column_name, column_type in additions.items():
                if column_name not in existing_columns:
                    connection.execute(text(
                        f"ALTER TABLE {table_name} ADD COLUMN {column_name} {column_type}"
                    ))
                    existing_columns.add(column_name)
                    if table_name == "monitoring_systems" and column_name == "farm_id":
                        first_farm_id = connection.execute(
                            text("SELECT id FROM farms ORDER BY id LIMIT 1")
                        ).scalar()
                        if first_farm_id is not None:
                            connection.execute(
                                text("UPDATE monitoring_systems SET farm_id = :farm_id WHERE farm_id IS NULL"),
                                {"farm_id": first_farm_id},
                            )
