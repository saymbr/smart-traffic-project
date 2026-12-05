# ARCHITECTURE : Système intelligent de routage des ambulances (Agadir)

> Document de référence de l'équipe. **Les contrats (sections 3 à 6) sont la source de vérité** : si un service change un format de message, il met d'abord ce fichier à jour (via pull request).

## 1. Vue d'ensemble

```mermaid
flowchart LR
    IOT["iot-simulator (Étudiant 2)<br/>GPS, trafic, BHNS"] -- "ambulance.gps<br/>traffic.update" --> MQ{{"RabbitMQ<br/>exchange traffic.events"}}
    CAR["carrefours (Étudiant 3)<br/>15 carrefours"] -- "carrefour.status<br/>(heartbeat)" --> MQ
    MQ -- "ambulance.gps<br/>traffic.update<br/>carrefour.status" --> RC["routing-coordinator (Étudiant 1)<br/>FastAPI + Dijkstra"]
    RC -- "carrefour.command.&lt;id&gt;" --> MQ
    MQ -- "carrefour.command.*" --> CAR
    RC <-- "verrous SET NX EX / Lua" --> RD[("Redis")]
    DASH["dashboard (Étudiant 3)"] -- "REST: /graph /ambulances /locks /route" --> RC
```

| # | Conteneur | Responsable | Port | Rôle |
|---|-----------|-------------|------|------|
| 1 | `routing-coordinator` | Étudiant 1 | 8000 | Cerveau : Dijkstra, verrous, priorités, commandes aux carrefours |
| 2 | `redis` | Étudiant 1 | 6379 | Verrous distribués sur les segments BHNS |
| 3 | `rabbitmq` | Étudiant 1 (config) | 5672 / 15672 | Bus de messages asynchrone (UI : guest / guest) |
| 4 | `iot-simulator` | Étudiant 2 | n/a | Simule positions GPS, trafic, BHNS |
| 5 | `carrefours` | Étudiant 3 | 8001 | Exécute les commandes de feux, envoie son statut |
| 6 | `dashboard` | Étudiant 3 | 8501 | Visualisation temps réel |

Règle de propriété : chacun ne modifie que **son dossier**. Seul l'Étudiant 1 modifie `docker-compose.yml` et `ARCHITECTURE.md` à la racine.

## 2. Communication : REST ou RabbitMQ ?

| | REST (HTTP) | RabbitMQ (AMQP) |
|---|---|---|
| Mode | Synchrone : demande → réponse | Asynchrone : publication / abonnement |
| Usage ici | « Calcule-moi un itinéraire » (`POST /route`), lecture d'état par le dashboard | Flux continus : GPS, trafic, statut et commandes des carrefours |
| Si le destinataire est en panne | Erreur immédiate | Le message attend dans la file |
| Couplage | Fort (l'appelant connaît l'URL) | Faible (l'émetteur ne connaît pas les consommateurs) |

## 3. Contrats RabbitMQ

- **Exchange** : `traffic.events` (type `topic`, durable)
- **File du routing-coordinator** : `routing.inbox`, liée aux clés `ambulance.gps`, `traffic.update`, `carrefour.status`
- **Format** : JSON, UTF-8, `content_type: application/json`. Les champs inconnus sont ignorés ; un message invalide est rejeté (loggé, jamais ré-essayé en boucle).
- Tous les noms sont modifiables par variables d'environnement (`RABBITMQ_EXCHANGE`, `RK_GPS`, `RK_TRAFFIC`, `RK_STATUS`, `RK_COMMAND_PREFIX`) sans toucher au code.

| Routing key | Émetteur → Récepteur | Corps |
|---|---|---|
| `ambulance.gps` | iot-simulator → routing | `{"ambulance_id":"A1","priority":"P1","lat":30.4221,"lon":-9.5981,"speed_kmh":40,"timestamp":"2026-12-05T10:00:00Z"}` |
| `traffic.update` | iot-simulator → routing | `{"segment_id":"S3","congestion":0.7,"timestamp":"..."}` (`congestion` entre 0 et 1) |
| `carrefour.status` | carrefours → routing | `{"carrefour_id":"C5","status":"OK","timestamp":"..."}` (`status` = `OK` ou `DOWN`) |
| `carrefour.command.<id>` | routing → carrefours | `{"carrefour_id":"C5","action":"GREEN_PRIORITY","ambulance_id":"A1","priority":"P1","eta_s":42.5,"duration_s":30,"timestamp":"..."}` |

Détails :
- `priority` : `"P1"` (urgence critique) ou `"P2"` (urgence importante).
- `action` : `GREEN_PRIORITY` (préparer le vert pour l'ambulance, qui arrive dans `eta_s` secondes, le maintenir `duration_s` secondes) ou `RESET` (retour au cycle normal : l'ambulance ne passe plus par ce carrefour).
- **Heartbeat** : chaque carrefour publie `carrefour.status` avec `OK` **toutes les 5 secondes**. Sans nouvelle pendant 15 s (`HEARTBEAT_TIMEOUT_S`), le routing le considère en panne. Un carrefour peut aussi annoncer `DOWN` explicitement.
- Le carrefour `Cx` s'abonne à `carrefour.command.Cx` (ou `carrefour.command.*`).
- Les messages de commande expirent après `duration_s` secondes (une commande périmée est inutile).

## 4. API REST du routing-coordinator (Swagger : http://localhost:8000/docs)

| Méthode | Route | Description |
|---|---|---|
| `POST` | `/route` | Calcule l'itinéraire, réserve les segments BHNS, envoie les commandes aux carrefours |
| `GET` | `/health` | État de Redis / RabbitMQ, carrefours en panne, routes actives |
| `GET` | `/ambulances` , `/ambulances/{id}` | Position et itinéraire courant |
| `DELETE` | `/ambulances/{id}/route` | Annule la route et libère les verrous |
| `GET` | `/graph` | 15 carrefours (statut) et segments (congestion) pour le dashboard |
| `GET` | `/locks` | Verrous Redis actifs (segment, ambulance, priorité, TTL restant) |
| `POST` | `/traffic` | Injecte une mise à jour de trafic (tests, sans RabbitMQ) |
| `POST` | `/admin/carrefours/{id}/down` , `/up` | Simule une panne de carrefour (démo) |

Exemple :

```bash
curl -X POST http://localhost:8000/route -H "Content-Type: application/json" \
  -d '{"ambulance_id":"A1","priority":"P1","origin_id":"C7","destination_id":"C15"}'
```

Réponse : `path`, `segments`, `distance_km`, `eta_s`, `locked_segments`, `preempted_ambulances`, `avoided_segments`, `commands_sent`, `degraded`, `warnings`.
L'origine peut aussi être une position GPS : `"origin": {"lat": 30.4221, "lon": -9.5981}` (ramenée au carrefour le plus proche).

Codes d'erreur : `404` carrefour inconnu ou aucun chemin ; `409` tous les chemins sont bloqués par des verrous de priorité égale ou supérieure (en-tête `Retry-After`) ; `422` requête invalide.

## 5. Redis : verrous distribués

- **Clé** : `lock:segment:<segment_id>` (ex. `lock:segment:S6`). **Valeur** : `<ambulance_id>|<rang>` (rang 1 = P1, rang 2 = P2). **TTL** : 60 s (`LOCK_TTL_S`).
- Seuls les segments **BHNS** sont verrouillés (accès exclusif).
- Prise du verrou : script Lua atomique (équivalent d'un `SET key value NX EX ttl` enrichi de la règle de priorité). Libération et prolongation : scripts Lua qui vérifient que l'appelant est bien le propriétaire.
- Le TTL est renouvelé à chaque position GPS reçue ; les verrous des segments déjà franchis sont libérés ; à l'arrivée ou à l'annulation, tous sont libérés.
- **Expiration** : si un verrou expire en route, il est repris automatiquement ; s'il a été pris entre-temps, l'ambulance est re-routée.

## 6. Les 15 carrefours et les segments

> ⚠️ **Noms et coordonnées approximatifs (à remplacer par les vraies données d'Agadir)** dans `routing-coordinator/graph_data.json`. Toute l'équipe doit utiliser ces identifiants (`C1`..`C15`, `S1`..`S22`). Le simulateur IoT doit générer des positions GPS à partir des `lat`/`lon` de ce fichier.

| ID | Nom | ID | Nom | ID | Nom |
|---|---|---|---|---|---|
| C1 | Marina | C6 | Boulevard du 20 Août | C11 | Founty |
| C2 | Place Al Amal | C7 | **Souk El Had** | C12 | Avenue du 29 Février |
| C3 | Boulevard Mohammed V | C8 | Avenue Hassan II | C13 | Boulevard Abderrahim Bouabid |
| C4 | Avenue des FAR | C9 | Place Salam | C14 | Rond-point Tilila |
| C5 | Rond-point Anza | C10 | Avenue Mohammed VI | C15 | **CHU Souss-Massa** |

Disposition en grille 3 × 5 : ligne nord `C1..C5` (S1..S4), ligne centrale `C6..C10` (S5..S8, **couloir BHNS**), ligne sud `C11..C15` (S9..S12), puis les liaisons verticales (S13..S22). Segments BHNS : `S5, S6, S7, S8`.

## 7. Algorithme de routage

1. Position GPS de l'ambulance → carrefour le plus proche (distance de Haversine).
2. Coût d'un segment (en secondes) : `temps_libre × (1 + 3 × congestion)`, avec `temps_libre = longueur / vitesse` (30 km/h route normale, 50 km/h voie BHNS).
3. **Dijkstra** (file de priorité `heapq`) sur les 15 carrefours.
4. Recherche en trois temps : (a) en évitant segments très encombrés (congestion ≥ 0,8) **et** carrefours en panne ; (b) sinon en autorisant les segments encombrés ; (c) sinon en traversant un carrefour en panne. Une ambulance n'est jamais laissée sans itinéraire.
5. Réservation des segments BHNS du chemin dans Redis. Si l'un est refusé, il est exclu et Dijkstra est relancé (maximum 4 tentatives).
6. Envoi de `GREEN_PRIORITY` à chaque carrefour du chemin avec son `eta_s`. Après un re-routage, `RESET` aux carrefours qui ne sont plus traversés.
7. Re-routage automatique si : nouveau segment saturé sur le chemin, carrefour en panne sur le chemin, ambulance hors itinéraire, verrou perdu ou préempté.

## 8. Priorités P1 / P2

| Situation sur un segment BHNS | Résultat |
|---|---|
| Libre | L'ambulance prend le verrou |
| Détenu par la même ambulance | Verrou renouvelé |
| Demandé par **P1**, détenu par **P2** | **P1 préempte** : le verrou lui est transféré, la P2 est re-routée immédiatement |
| Demandé par **P2**, détenu par **P1** | **P2 refusée** : segment exclu, autre itinéraire (ou `409` / statut `WAITING` si aucune alternative, avec nouvel essai automatique toutes les 5 s) |
| Même priorité | Premier arrivé, premier servi |

## 9. Pannes et reprise

| Panne | Détection | Réaction |
|---|---|---|
| Carrefour hors service | Message `DOWN` ou heartbeat absent > 15 s | Carrefour exclu du graphe, ambulances concernées re-routées, aucune commande envoyée au carrefour en panne ; il revient dans le graphe dès qu'il renvoie `OK` |
| Redis indisponible | Exception / timeout (2 s) | **Mode dégradé** : itinéraires calculés sans verrous, `degraded: true` et avertissement dans la réponse. L'ambulance n'est jamais bloquée |
| Service qui plante avec des verrous | n/a | Les verrous expirent seuls (TTL 60 s) |
| RabbitMQ indisponible | Échec de connexion / publication | Le service démarre quand même, reconnexion automatique (backoff), commandes comptées comme non livrées et signalées dans `warnings` |
| Message invalide | Validation Pydantic | Message écarté et loggé (pas de boucle infinie) |

## 10. Lancer le projet

```bash
cp .env.example .env
docker compose up --build redis rabbitmq routing-coordinator   # ma partie seule
docker compose up --build                                      # les 6 conteneurs (quand tous les dossiers existent)
```

Tests du routing-coordinator (sans Docker) :

```bash
cd routing-coordinator
pip install -r requirements-dev.txt
pytest
```

Workflow Git : une branche par ticket (`SAR-12-nom-court`), pull request vers `main`, une relecture avant fusion.

## 11. Questions du professeur : réponses courtes

- **Pourquoi Dijkstra ?** Il garantit le chemin de coût minimal sur un graphe à poids positifs, ce qui est notre cas (temps de parcours). Avec 15 carrefours le calcul est instantané, et les poids sont recalculés à chaque mise à jour du trafic.
- **Pourquoi Redis ?** Il est rapide, partagé entre services et offre des opérations atomiques. Un verrou avec TTL garantit l'exclusivité d'un segment BHNS et l'auto-libération en cas de panne, sans verrou orphelin.
- **REST vs RabbitMQ ?** REST est synchrone (question/réponse) : parfait pour « calculer un itinéraire ». RabbitMQ est asynchrone (publication/abonnement) : parfait pour les flux continus (GPS, trafic, commandes) car il découple les services et met les messages en attente si un consommateur est arrêté.
- **Comment fonctionne P1/P2 ?** Voir section 8 : P1 préempte P2, P2 ne préempte jamais P1, à priorité égale le premier arrivé garde le segment.
- **Que se passe-t-il si un carrefour tombe en panne ?** Section 9 : détection par `DOWN` ou heartbeat manquant, exclusion du graphe, re-routage des ambulances concernées, reprise automatique au retour du heartbeat.

## 12. Décisions à valider avec l'équipe

- [ ] Les noms d'exchange et routing keys ci-dessus correspondent à `iot-simulator/rabbitmq_publisher.py` (sinon on adapte ce fichier **ou** le `.env`).
- [ ] Les champs de `ambulance.gps` et `traffic.update` correspondent à `iot-simulator/models.py`.
- [ ] Les carrefours envoient un heartbeat `carrefour.status` toutes les 5 s.
- [ ] Les vrais noms et coordonnées des 15 carrefours remplacent les valeurs provisoires de `graph_data.json`.
