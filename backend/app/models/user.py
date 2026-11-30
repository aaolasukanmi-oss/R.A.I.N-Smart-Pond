from sqlalchemy import Column, ForeignKey, Integer, String, DateTime
from datetime import datetime, timezone
from app.core.database import Base

class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String, unique=True, index=True, nullable=False)  # Replaces email
    full_name = Column(String, nullable=True)
    email = Column(String, nullable=True)
    hashed_password = Column(String, nullable=False)
    recovery_code_hash = Column(String, nullable=True)
    role = Column(String, nullable=False)  # "admin", "manager", "farmer"
    farm_id = Column(Integer, ForeignKey("farms.id"), nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc))