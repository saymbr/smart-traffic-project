from traffic_simulator import TrafficSimulator


def test_calcul_congestion():
    simulator = TrafficSimulator.__new__(TrafficSimulator)
    simulator.road_capacity = 100

    congestion = simulator.calculate_congestion(50)

    assert congestion == 50.0


def test_congestion_maximale():
    simulator = TrafficSimulator.__new__(TrafficSimulator)
    simulator.road_capacity = 100

    congestion = simulator.calculate_congestion(120)

    assert congestion == 100.0


def test_congestion_zero():
    simulator = TrafficSimulator.__new__(TrafficSimulator)
    simulator.road_capacity = 100

    congestion = simulator.calculate_congestion(0)

    assert congestion == 0.0