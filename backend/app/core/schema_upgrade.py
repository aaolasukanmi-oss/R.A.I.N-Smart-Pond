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
        "growth_stage": "VARCHAR NOT NULL DEFAULT 'fingerlings'",
        # Probe calibration record. DATE / INTEGER / TIMESTAMP are spelled the
        # way both SQLite and Postgres accept them, and each addition is either
        # nullable or defaulted so the ALTER succeeds on a table with rows.
        "do_probe_calibrated_at": "DATE",
        "kit_calibrated_at": "DATE",
        "recalibrate_days": "INTEGER NOT NULL DEFAULT 90",
        "calibration_updated_at": "TIMESTAMP WITH TIME ZONE",
    },
    "fish_growth_records": {
        "species_id": "VARCHAR REFERENCES fish_species(id)",
    },
    "notifications": {
        "reading_source": "VARCHAR",
        "reading_timestamp": "TIMESTAMP WITH TIME ZONE",
    },
    "device_readings": {
        "is_demo": "BOOLEAN NOT NULL DEFAULT FALSE",
    },
    "security_events": {
        "farm_id": "INTEGER",
    },
}


def _ensure_table_exists(connection, table_name: str, ddl: str) -> bool:
    """Create a table if it does not already exist. Returns True if created."""
    inspector = inspect(connection)
    if table_name in inspector.get_table_names():
        return False
    connection.execute(text(f"CREATE TABLE {table_name} ({ddl})"))
    return True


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

        if "ponds" in tables and "fish_species" in tables:
            id_column = (
                "INTEGER PRIMARY KEY AUTOINCREMENT"
                if connection.dialect.name == "sqlite"
                else "SERIAL PRIMARY KEY"
            )
            _ensure_table_exists(connection, "pond_stockings", f"""
                id {id_column},
                pond_id INTEGER NOT NULL REFERENCES ponds(id) ON DELETE CASCADE,
                species_id VARCHAR NOT NULL REFERENCES fish_species(id),
                quantity INTEGER NOT NULL DEFAULT 0,
                average_weight_g FLOAT NOT NULL DEFAULT 0.0,
                stocking_date TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
                created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
            """)
            connection.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_pond_stockings_pond_id ON pond_stockings (pond_id)"
            ))
            connection.execute(text(
                "CREATE INDEX IF NOT EXISTS ix_pond_stockings_species_id ON pond_stockings (species_id)"
            ))
            connection.execute(text(
                "INSERT INTO pond_stockings "
                "(pond_id, species_id, quantity, average_weight_g, stocking_date, created_at) "
                "SELECT ponds.id, ponds.species_id, 0, 0.0, "
                "COALESCE(ponds.registration_date, CURRENT_TIMESTAMP), "
                "COALESCE(ponds.registration_date, CURRENT_TIMESTAMP) "
                "FROM ponds "
                "JOIN fish_species ON fish_species.id = ponds.species_id "
                "WHERE ponds.species_id IS NOT NULL "
                "AND NOT EXISTS ("
                "SELECT 1 FROM pond_stockings "
                "WHERE pond_stockings.pond_id = ponds.id "
                "AND pond_stockings.species_id = ponds.species_id)"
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
