import random


class GPSGenerator:

    def __init__(self):
        # Zone geographique d'Agadir
        self.latitude_min = 30.35
        self.latitude_max = 30.48

        self.longitude_min = -9.65
        self.longitude_max = -9.52

    def generate_position(self):
        latitude = random.uniform(
            self.latitude_min,
            self.latitude_max
        )

        longitude = random.uniform(
            self.longitude_min,
            self.longitude_max
        )

        return {
            "latitude": round(latitude, 6),
            "longitude": round(longitude, 6)
        }


if __name__ == "__main__":
    gps = GPSGenerator()

    position = gps.generate_position()

    print("Position GPS generee :")
    print(position)