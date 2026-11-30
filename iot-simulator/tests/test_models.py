import pytest
from models import AmbulanceGPS


def test_ambulance_urgence():
    ambulance = AmbulanceGPS(
        ambulance_id="AMB001",
        latitude=30.42,
        longitude=-9.60,
        priority="urgence",
        speed=60
    )

    assert ambulance.priority == "urgence"


def test_ambulance_normale():
    ambulance = AmbulanceGPS(
        ambulance_id="AMB002",
        latitude=30.43,
        longitude=-9.61,
        priority="normale",
        speed=40
    )

    assert ambulance.priority == "normale"


def test_priorite_invalide():
    with pytest.raises(ValueError):
        AmbulanceGPS(
            ambulance_id="AMB003",
            latitude=30.42,
            longitude=-9.60,
            priority="P1",
            speed=60
        )