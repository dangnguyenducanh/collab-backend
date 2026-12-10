| scenario | gateways | LB | reps passed | acked items | missing | unacked at end | reconnect p50 / p95 / max ms | longest ack latency ms | late-delivery window ms (converge after fault) | LB marks it down ms | persist queue peak | catch-ups |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| gateway-kill | 2 | rr | 5/5 | 127235 | 0 | 0 | 844 [711-1239] / 1012 [811-1647] / 1041 [814-1652] | 1127 [823-1633] | 1112 [913-1755] | 753 [629-1269] | 172 [98-200] | 0 [0-0] |
| gateway-kill | 4 | rr | 5/5 | 127446 | 0 | 0 | 227 [128-269] / 1080 [680-1316] / 1080 [680-1316] | 1144 [718-1294] | 1191 [797-1398] | 934 [650-1245] | 98 [27-109] | 0 [0-0] |
| gateway-kill-hash | 2 | hash | 5/5 | 127228 | 0 | 0 | 1722 [802-1897] / 1793 [862-1994] / 1797 [874-2000] | 1854 [868-2130] | 1937 [928-2120] | 964 [426-1236] | 78 [29-113] | 0 [0-0] |
| gateway-kill-hash | 4 | hash | 5/5 | 127119 | 0 | 0 | 1144 [1036-1567] / 1293 [1173-1662] / 1330 [1173-1680] | 1356 [1234-1710] | 1392 [1303-1813] | 1068 [824-1489] | 36 [25-62] | 0 [0-0] |
| gateway-kill-hash (re-run, final configuration) | 4 | hash | 5/5 | 127272 | 0 | 0 | 1277 [776-1375] / 1412 [831-1553] / 1420 [840-1554] | 1514 [880-1703] | 1525 [956-1704] | 922 [722-1242] | 25 [23-91] | 0 [0-0] |
| redis-restart | 2 | rr | 5/5 | 127657 | 0 | 0 | - | 463 [243-624] | 1910 [1599-2033] | - | 1087 [32-1669] | 44 [37-48] |
| pg-partition | 2 | rr | 5/5 | 127364 | 0 | 0 | - | 10414 [10371-10514] | 0 [0-0] | - | 1518 [1412-1636] | 0 [0-0] |

Consistent hashing: documents whose gateway changed when the node died (`placement`), per repetition
| scenario | rep | documents on the dead gateway | moved at kill | only the dead gateway's documents moved |
|---|---|---|---|---|
| gateway-kill-hash-g2 | 1 | 5 | 5 | True |
| gateway-kill-hash-g2 | 2 | 4 | 4 | True |
| gateway-kill-hash-g2 | 3 | 5 | 5 | True |
| gateway-kill-hash-g2 | 4 | 5 | 5 | True |
| gateway-kill-hash-g2 | 5 | 5 | 5 | True |
| gateway-kill-hash-g4 | 1 | 4 | 4 | True |
| gateway-kill-hash-g4 | 2 | 2 | 2 | True |
| gateway-kill-hash-g4 | 3 | 3 | 3 | True |
| gateway-kill-hash-g4 | 4 | 5 | 5 | True |
| gateway-kill-hash-g4 | 5 | 4 | 4 | True |
| gateway-kill-hash-g4-final | 1 | 6 | 6 | True |
| gateway-kill-hash-g4-final | 2 | 4 | 4 | True |
| gateway-kill-hash-g4-final | 3 | 5 | 5 | True |
| gateway-kill-hash-g4-final | 4 | 2 | 2 | True |
| gateway-kill-hash-g4-final | 5 | 3 | 3 | True |

Postgres partition (10 s), per repetition: ack stall, the room opened on a document nobody had open
| rep | partition ms | longest ack latency ms | persist queue peak | clients closed by the gateway | fresh room: closes before first sync (by code) | first sync ms after the heal started | synced before heal |
|---|---|---|---|---|---|---|---|
| 1 | 10002 | 10453 | 1590 | 0 | {'1006': 6} | 2087 | False |
| 2 | 10000 | 10371 | 1428 | 0 | {'1006': 6} | 2078 | False |
| 3 | 10000 | 10388 | 1518 | 0 | {'1006': 7} | 3487 | False |
| 4 | 10000 | 10514 | 1636 | 0 | {'1006': 6} | 589 | False |
| 5 | 10001 | 10414 | 1412 | 0 | {'1006': 6} | 156 | False |

Before the room-open fix (kept as evidence; same harness, the first version of the gateway)
| file | repetitions | passed | not converged | missing acknowledged items |
|---|---|---|---|---|
| gateway-kill-g2.json | 5 | 5 | 0 | 0 |
| gateway-kill-g4-with-diagnosis.json | 6 | 0 | 6 | 0 |
| gateway-kill-g4.json | 5 | 3 | 2 | 0 |
| gateway-kill-hash-g2.json | 5 | 5 | 0 | 0 |
| gateway-kill-hash-g4.json | 5 | 5 | 0 | 0 |
| pg-partition-g2.json | 5 | 5 | 0 | 0 |
| redis-restart-g2.json | 5 | 5 | 0 | 0 |
