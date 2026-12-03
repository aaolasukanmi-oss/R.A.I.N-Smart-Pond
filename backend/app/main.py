import logging
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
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

logger = logging.getLogger(__name__)


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": jsonable_encoder(exc.detail)},
        headers=exc.headers,
    )


@app.exception_handler(Exception)
async def unhandled_exception_handler(request: Request, exc: Exception):
    logger.error(
        "Unhandled request exception",
        exc_info=(type(exc), exc, exc.__traceback__),
    )
    return JSONResponse(
        status_code=500,
        content={"detail": "Internal server error."},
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


@app.api_route(
    "/api/{unmatched_path:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"],
)
def unmatched_api_route(unmatched_path: str):
    return JSONResponse(
        status_code=404,
        content={"detail": "API route not found."},
    )


@app.get("/health")
def health():
    return {
        "project": "RAIN Smart Pond",
        "status": "Backend operational - Full Water Quality Assessment & Monitoring Engine Ready"
    }

frontend_dir = Path(__file__).resolve().parents[2] / "frontend"
app.mount("/", StaticFiles(directory=frontend_dir, html=True), name="frontend")