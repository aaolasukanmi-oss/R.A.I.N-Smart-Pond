from pathlib import Path

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from app.core.database import engine, Base, SessionLocal
from app.models import user, pond, monitoring, devices, species
from app.api import auth, ponds, devices as devices_api
from app.api import monitoring as monitoring_api
from app.api import species as species_api
from app.services.species_database import seed_fish_species_database
from app.core.schema_upgrade import upgrade_sqlite_schema

Base.metadata.create_all(bind=engine)

# Seed the fish species database on startup.
db = SessionLocal()
try:
    seed_fish_species_database(db)
finally:
    db.close()
upgrade_sqlite_schema(engine)

app = FastAPI(
    title="Low-Cost Fish Pond Water Quality Monitoring System (LCFPWQMS)",
    description="API for monitoring fish pond water quality, Catfish & Tilapia reference assessments, and role-based dashboards.",
    version="1.0.0"
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5500",
        "http://127.0.0.1:5500",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(ponds.router)
app.include_router(devices_api.router)
app.include_router(monitoring_api.router)
app.include_router(species_api.router)

@app.get("/health")
def health():
    return {
        "project": "RAIN Smart Pond",
        "status": "Backend operational - Full Water Quality Assessment & Monitoring Engine Ready"
    }

frontend_dir = Path(__file__).resolve().parents[2] / "frontend"
app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")