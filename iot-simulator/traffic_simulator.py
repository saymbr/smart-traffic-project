import random
import time

from rabbitmq_publisher import RabbitMQPublisher


class TrafficSimulator:

    def __init__(self, sensor_id, road_capacity=100):
        self.sensor_id = sensor_id
        self.road_capacity = road_capacity
        self.publisher = RabbitMQPublisher()

    def generate_vehicle_count(self):
        # Cas particulier : trafic dense autour de Souk El Had
        if self.sensor_id == "SOUK001":
            return random.randint(60, 95)

        # Trafic normal pour les autres routes
        return random.randint(10, 60)

    def calculate_congestion(self, vehicle_count):
        congestion = (vehicle_count / self.road_capacity) * 100

        return round(min(congestion, 100), 2)

    def simulate(self):
        while True:
            vehicle_count = self.generate_vehicle_count()

            congestion = self.calculate_congestion(vehicle_count)

            traffic_data = {
                "sensor_id": self.sensor_id,
                "vehicle_count": vehicle_count,
                "congestion_percentage": congestion
            }

            self.publisher.publish("iot.traffic", traffic_data)

            print("Donnees de trafic envoyees :")
            print(traffic_data)

            time.sleep(5)

    def close(self):
        self.publisher.close()


if __name__ == "__main__":
    simulator = TrafficSimulator(sensor_id="SOUK001")

    try:
        simulator.simulate()
    except KeyboardInterrupt:
        print("\nSimulation arretee.")
        simulator.close()