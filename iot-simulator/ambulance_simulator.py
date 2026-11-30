import time

from gps_generator import GPSGenerator
from models import AmbulanceGPS
from rabbitmq_publisher import RabbitMQPublisher


class AmbulanceSimulator:

    def __init__(self, ambulance_id, priority):
        self.ambulance_id = ambulance_id
        self.priority = priority
        self.gps = GPSGenerator()
        self.publisher = RabbitMQPublisher()

    def simulate(self):
        while True:
            position = self.gps.generate_position()

            ambulance_data = AmbulanceGPS(
                ambulance_id=self.ambulance_id,
                latitude=position["latitude"],
                longitude=position["longitude"],
                priority=self.priority,
                speed=60
            )

            self.publisher.publish(
                "iot.gps",
                ambulance_data.model_dump()
            )

            print("Position de l'ambulance envoyee :")
            print(ambulance_data)

            time.sleep(5)

    def close(self):
        self.publisher.close()


if __name__ == "__main__":
    ambulance = AmbulanceSimulator(
        ambulance_id="AMB001",
        priority="urgence"
    )

    try:
        ambulance.simulate()
    except KeyboardInterrupt:
        print("\nSimulation arretee.")
        ambulance.close()