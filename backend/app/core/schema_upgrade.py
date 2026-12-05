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
    "ponds": {
        "species_id": "VARCHAR REFERENCES fish_species(id)",
    },
    "notifications": {
        "reading_source": "VARCHAR",
        "reading_timestamp": "TIMESTAMP WITH TIME ZONE",
    },
    "device_readings": {
        "is_demo": "BOOLEAN NOT NULL DEFAULT FALSE",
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

        if "ponds" in tables:
            connection.execute(text(
                "UPDATE ponds SET species_id = CASE lower(trim(fish_species)) "
                "WHEN 'catfish' THEN 'catfish' "
                "WHEN 'tilapia' THEN 'tilapia' "
                "ELSE species_id END "
                "WHERE species_id IS NULL"
            ))
            connection.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_ponds_species_id ON ponds (species_id)"
            ))

        if "fish_reference_ranges" in tables:
            reference_columns = {
                column["name"]
                for column in inspect(connection).get_columns("fish_reference_ranges")
            }
            for column_name in (
                "profile_status",
                "reference_values_pending",
                "approval_note",
                "parameter_approval_note",
            ):
                if column_name in reference_columns:
                    connection.execute(text(
                        f"ALTER TABLE fish_reference_ranges DROP COLUMN {column_name}"
                    ))
