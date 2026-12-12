
import pika
import json
import os
from dotenv import load_dotenv


# Charger les variables du fichier .env
load_dotenv()


class RabbitMQPublisher:

    def __init__(self):

        username = os.getenv("RABBITMQ_USER")
        password = os.getenv("RABBITMQ_PASSWORD")
        host = os.getenv("RABBITMQ_HOST", "localhost")
        port = int(os.getenv("RABBITMQ_PORT", "5672"))

        if not username or not password:
            raise ValueError(
                "Identifiants RabbitMQ manquants dans le fichier .env"
            )

        credentials = pika.PlainCredentials(
            username=username,
            password=password
        )

        parameters = pika.ConnectionParameters(
            host=host,
            port=port,
            credentials=credentials,
            heartbeat=60,
            connection_attempts=3,
            retry_delay=2
        )

        self.connection = pika.BlockingConnection(parameters)
        self.channel = self.connection.channel()

        # Creation des trois files RabbitMQ
        self.channel.queue_declare(queue="iot.gps", durable=True)
        self.channel.queue_declare(queue="iot.traffic", durable=True)
        self.channel.queue_declare(queue="corridor.commands", durable=True)

        print("Connexion a RabbitMQ reussie !")
        print("Les trois files ont ete creees.")

    def publish(self, queue_name, message):
        self.channel.basic_publish(
            exchange="",
            routing_key=queue_name,
            body=json.dumps(message),
            properties=pika.BasicProperties(delivery_mode=2)
        )

        print(f"Message envoye vers {queue_name}")

    def close(self):
        if self.connection and self.connection.is_open:
            self.connection.close()
            print("Connexion RabbitMQ fermee.")
if __name__ == "__main__":
    publisher = RabbitMQPublisher()
    publisher.close()