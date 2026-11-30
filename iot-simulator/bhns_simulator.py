import time
from datetime import datetime

from rabbitmq_publisher import RabbitMQPublisher


class BHNSSimulator:

    def __init__(self):
        self.publisher = RabbitMQPublisher()

        self.segments = [
            "BHNS001",
            "BHNS002",
            "BHNS003",
            "BHNS004"
        ]

        self.buses = ["BUS001", "BUS002", "BUS003"]

        self.cycle = 0

    def simulate(self):
        while True:

            # Calculer la position de chaque bus
            positions = {}

            for i, bus_id in enumerate(self.buses):
                index = (self.cycle + i) % len(self.segments)
                positions[bus_id] = self.segments[index]

            # Calculer l'occupation de chaque segment
            for segment_id in self.segments:

                bus_ids = [
                    bus_id
                    for bus_id, position in positions.items()
                    if position == segment_id
                ]

                bus_data = {
                    "segment_id": segment_id,
                    "occupied": len(bus_ids) > 0,
                    "bus_ids": bus_ids,
                    "timestamp": datetime.now().isoformat()
                }

                self.publisher.publish(
                    "corridor.commands",
                    bus_data
                )

                print("Etat du segment BHNS :")
                print(bus_data)

            self.cycle += 1
            time.sleep(5)

    def close(self):
        self.publisher.close()


if __name__ == "__main__":

    simulator = BHNSSimulator()

    try:
        simulator.simulate()

    except KeyboardInterrupt:
        print("\nSimulation arretee.")
        simulator.close()