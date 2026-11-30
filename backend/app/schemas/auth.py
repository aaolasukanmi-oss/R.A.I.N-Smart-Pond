from pydantic import BaseModel, Field, field_validator
from typing import Optional

class UserCreate(BaseModel):
    username: str = Field(
        ...,
        min_length=5,
        max_length=15,
        pattern="^[a-zA-Z0-9_]+$",
        description="5 to 15 characters; letters, numbers, and underscores only."
    )
    password: str = Field(..., min_length=6)
    role: str

    @field_validator("username")
    @classmethod
    def normalize_username(cls, v: str) -> str:
        return v.strip().lower()

class AdminRegisterRequest(BaseModel):
    username: str = Field(
        ...,
        min_length=5,
        max_length=15,
        pattern="^[a-zA-Z0-9_]+$",
        description="5 to 15 characters; letters, numbers, and underscores only."
    )
    password: str = Field(..., min_length=6)
    farm_name: str

    @field_validator("username")
    @classmethod
    def normalize_username(cls, v: str) -> str:
        return v.strip().lower()

class StaffCreateRequest(BaseModel):
    full_name: str = Field(..., min_length=1)
    username: str = Field(
        ...,
        min_length=5,
        max_length=15,
        pattern="^[a-zA-Z0-9_]+$",
        description="5 to 15 characters; letters, numbers, and underscores only."
    )
    password: str = Field(..., min_length=6)
    role: str  # "manager" or "farmer"

    @field_validator("username")
    @classmethod
    def normalize_username(cls, v: str) -> str:
        return v.strip().lower()

class UserLogin(BaseModel):
    username: str
    password: str

class TokenResponse(BaseModel):
    access_token: str
    token_type: str
    role: str
    username: str

class UserResponse(BaseModel):
    id: int
    username: str
    full_name: Optional[str] = None
    role: str
    farm_id: Optional[int] = None

    class Config:
        from_attributes = True

class ResetPasswordRequest(BaseModel):
    username: str
    recovery_code: str
    new_password: str = Field(..., min_length=6)

    @field_validator("username")
    @classmethod
    def normalize_username(cls, v: str) -> str:
        return v.strip().lower()

class ResetPasswordResponse(BaseModel):
    message: str
    new_recovery_code: str