from sqlalchemy import Boolean, Column, Float, ForeignKey, JSON, String, Text

from app.core.database import Base


class FishSpecies(Base):
    __tablename__ = "fish_species"

    id = Column(String, primary_key=True)
    display_name = Column(String, nullable=False)
    common_name = Column(String, nullable=False)
    scientific_name = Column(String, nullable=False)
    water_type = Column(String, nullable=False)
    is_active = Column(Boolean, nullable=False)


class SpeciesParameter(Base):
    __tablename__ = "parameters"

    id = Column(String, primary_key=True)
    label = Column(String, nullable=False)
    unit = Column(String, nullable=False)
    input_source = Column(String, nullable=False)
    is_derived = Column(Boolean, nullable=False)


class SpeciesLimit(Base):
    __tablename__ = "species_limits"

    species_id = Column(String, ForeignKey("fish_species.id"), primary_key=True)
    parameter_id = Column(String, ForeignKey("parameters.id"), primary_key=True)
    safe_min = Column(Float, nullable=True)
    safe_max = Column(Float, nullable=True)
    warn_min = Column(Float, nullable=True)
    warn_max = Column(Float, nullable=True)
    reference = Column(Text, nullable=False)
    design_note = Column(Text, nullable=False)
    reason_warning = Column(Text, nullable=False)
    reason_danger = Column(Text, nullable=False)
    suggested_action = Column(Text, nullable=False)
    source_ids = Column(JSON, nullable=False)


class SpeciesSource(Base):
    __tablename__ = "sources"

    id = Column(String, primary_key=True)
    species_id = Column(String, ForeignKey("fish_species.id"), nullable=False)
    title = Column(Text, nullable=False)
    url = Column(Text, nullable=False)
    note = Column(Text, nullable=False)
