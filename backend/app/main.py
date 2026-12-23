import logging
import os
from threading import Event, Thread
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.encoders import jsonable_encoder
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy.exc import SQLAlchemyError
from app.core.database import engine, Base, SessionLocal
from app.core.sensor_alert_config import MISSING_DATA_SCAN_INTERVAL_SECONDS
from app.models import (
    user,
    pond,
    monitoring,
    devices,
    species,
    security_event,
    sensor_alert,
    alert_action,
)
from app.api import auth, ponds, devices as devices_api
from app.api import monitoring as monitoring_api
from app.api import species as species_api
from app.services.species_database import seed_fish_species_database
from app.services.sensor_alerts import check_missing_sensor_data
from app.core.schema_upgrade import upgrade_sqlite_schema

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
}

DASHBOARD_ORIGIN = os.getenv("DASHBOARD_ORIGIN", "").strip().rstrip("/")
dashboard_origin_url = urlsplit(DASHBOARD_ORIGIN)
if (
    dashboard_origin_url.scheme not in {"http", "https"}
    or not dashboard_origin_url.netloc
    or dashboard_origin_url.path
    or dashboard_origin_url.query
    or dashboard_origin_url.fragment
    or dashboard_origin_url.username
    or dashboard_origin_url.password
):
    raise RuntimeError(
        "DASHBOARD_ORIGIN must be set to the dashboard origin, such as "
        "https://dashboard.example.com."
    )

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


def _monitor_missing_sensor_data(stop_event: Event) -> None:
    while not stop_event.is_set():
        db = SessionLocal()
        try:
            check_missing_sensor_data(db)
        except SQLAlchemyError:
            db.rollback()
            logger.exception("Missing sensor-data alert scan failed")
        finally:
            db.close()
        if stop_event.wait(MISSING_DATA_SCAN_INTERVAL_SECONDS):
            break


@app.on_event("startup")
def start_missing_sensor_data_monitor() -> None:
    stop_event = Event()
    monitor = Thread(
        target=_monitor_missing_sensor_data,
        args=(stop_event,),
        name="missing-sensor-data-monitor",
        daemon=True,
    )
    app.state.missing_sensor_data_stop = stop_event
    app.state.missing_sensor_data_thread = monitor
    monitor.start()


@app.on_event("shutdown")
def stop_missing_sensor_data_monitor() -> None:
    stop_event = getattr(app.state, "missing_sensor_data_stop", None)
    monitor = getattr(app.state, "missing_sensor_data_thread", None)
    if stop_event is not None:
        stop_event.set()
    if monitor is not None:
        monitor.join(timeout=5)


@app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    detail = (
        "Internal server error."
        if exc.status_code >= 500
        else jsonable_encoder(exc.detail)
    )
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": detail},
        headers={**(exc.headers or {}), **SECURITY_HEADERS},
    )


@app.exception_handler(RequestValidationError)
async def request_validation_exception_handler(
    request: Request,
    exc: RequestValidationError,
):
    return JSONResponse(
        status_code=422,
        content={"detail": "Invalid request."},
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
        headers=SECURITY_HEADERS,
    )


app.add_middleware(
    CORSMiddleware,
    allow_origins=[DASHBOARD_ORIGIN],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_security_headers(request: Request, call_next):
    response = await call_next(request)
    for name, value in SECURITY_HEADERS.items():
        response.headers[name] = value
    return response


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