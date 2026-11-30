from ambulance_simulator import AmbulanceSimulator
from traffic_simulator import TrafficSimulator
from bhns_simulator import BHNSSimulator


def main():
    print("===== SMART SAMU - IOT SIMULATOR =====")
    print("1. Simuler une ambulance")
    print("2. Simuler le trafic routier")
    print("3. Simuler les bus BHNS")

    choice = input("\nChoisissez un simulateur (1, 2 ou 3) : ")

    if choice == "1":
        simulator = AmbulanceSimulator("AMB001", "urgence")

    elif choice == "2":
        simulator = TrafficSimulator("SOUK001")

    elif choice == "3":
        simulator = BHNSSimulator()

    else:
        print("Choix invalide.")
        return

    try:
        simulator.simulate()

    except KeyboardInterrupt:
        print("\nSimulation arretee.")

    finally:
        simulator.close()


if __name__ == "__main__":
    main()