import unittest
from datetime import datetime, timezone

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.ponds import explain_pond, router
from app.core.database import Base
from app.core.security import get_current_user
from app.models.monitoring import SensorReading
from app.models.pond import Farm, Pond
from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter
from app.models.user import User


class PondExplanationTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        with Session(self.engine) as db:
            admin = User(
                username="explanation_admin",
                hashed_password="hash",
                role="admin",
            )
            farmer = User(
                username="explanation_farmer",
                hashed_password="hash",
                role="farmer",
            )
            db.add_all([admin, farmer])
            db.flush()
            farm = Farm(name="Explanation farm", admin_id=admin.id)
            db.add(farm)
            db.flush()
            admin.farm_id = farm.id
            farmer.farm_id = farm.id
            species = FishSpecies(
                id="explain-catfish",
                display_name="Catfish",
                common_name="Catfish",
                scientific_name="Clarias gariepinus",
                water_type="Freshwater",
                is_active=True,
            )
            db.add(species)
            db.add_all([
                SpeciesParameter(
                    id="temperature_c",
                    label="Temperature",
                    unit="°C",
                    input_source="sensor",
                    is_derived=False,
                ),
                SpeciesParameter(
                    id="ph",
                    label="pH",
                    unit="pH",
                    input_source="manual",
                    is_derived=False,
                ),
            ])
            db.add_all([
                SpeciesLimit(
                    species_id=species.id,
                    parameter_id="temperature_c",
                    safe_min=26,
                    safe_max=30,
                    warn_min=22,
                    warn_max=36,
                    reference="Test reference",
                    design_note="Test note",
                    reason_warning="The temperature may affect feeding.",
                    reason_danger="High temperature can stress fish.",
                    suggested_action="Check the thermometer and shade the pond.",
                    source_ids=[],
                ),
                SpeciesLimit(
                    species_id=species.id,
                    parameter_id="ph",
                    safe_min=6.5,
                    safe_max=8.5,
                    warn_min=6,
                    warn_max=9,
                    reference="Test reference",
                    design_note="Test note",
                    reason_warning="The pH may affect fish health.",
                    reason_danger="The pH may harm fish.",
                    suggested_action="Re-test pH with a fresh kit.",
                    source_ids=[],
                ),
            ])
            pond = Pond(
                pond_id_code="POND-EXPLAIN",
                name="North Pond",
                farm_id=farm.id,
                fish_species="Catfish",
                species_id=species.id,
                farmer_id=farmer.id,
            )
            db.add(pond)
            db.flush()
            now = datetime.now(timezone.utc)
            db.add_all([
                SensorReading(
                    pond_id=pond.id,
                    parameter_name="Temperature",
                    value=40.0,
                    unit="°C",
                    source_type="manual",
                    is_demo=False,
                    timestamp=now,
                ),
                SensorReading(
                    pond_id=pond.id,
                    parameter_name="pH",
                    value=7.2,
                    unit="pH",
                    source_type="manual",
                    is_demo=False,
                    timestamp=now,
                ),
            ])
            db.commit()
            self.pond_id = pond.id
            self.admin_id = admin.id
            self.farmer_id = farmer.id

    def tearDown(self):
        self.engine.dispose()

    def test_explanation_uses_latest_values_limits_and_rule_status(self):
        with Session(self.engine) as db:
            explanation = explain_pond(
                self.pond_id,
                db,
                db.get(User, self.admin_id),
            )

        self.assertEqual(
            set(explanation),
            {"summary", "issues", "suggestions"},
        )
        self.assertIn("endangered", explanation["summary"])
        self.assertIn("pH: 7.2 pH", explanation["summary"])
        self.assertTrue(any("40 °C" in issue for issue in explanation["issues"]))
        self.assertTrue(any(
            "22.96" in issue and "34.72" in issue
            for issue in explanation["issues"]
        ))
        self.assertIn(
            "Check the thermometer and shade the pond.",
            explanation["suggestions"],
        )
        self.assertFalse(any("41" in text for text in [
            explanation["summary"],
            *explanation["issues"],
            *explanation["suggestions"],
        ]))

    def test_explanation_requires_pond_access(self):
        with Session(self.engine) as db:
            stranger = User(
                username="unassigned_farmer",
                hashed_password="hash",
                role="farmer",
                farm_id=db.get(User, self.farmer_id).farm_id,
            )
            db.add(stranger)
            db.commit()
            with self.assertRaises(HTTPException) as error:
                explain_pond(self.pond_id, db, stranger)
        self.assertEqual(error.exception.status_code, 404)

    def test_explanation_handles_missing_species_limits(self):
        with Session(self.engine) as db:
            pond = db.get(Pond, self.pond_id)
            pond.species_id = None
            db.commit()
            explanation = explain_pond(
                self.pond_id,
                db,
                db.get(User, self.admin_id),
            )
        self.assertIn("No species limits", explanation["summary"])
        self.assertEqual(explanation["issues"], [])
        self.assertTrue(explanation["suggestions"])

    def test_endpoint_requires_signed_in_user_dependency(self):
        route = next(
            route for route in router.routes
            if route.path == "/api/ponds/{id}/explain"
        )
        self.assertTrue(any(
            dependency.call is get_current_user
            for dependency in route.dependant.dependencies
        ))


if __name__ == "__main__":
    unittest.main()
