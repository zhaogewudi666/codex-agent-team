# Duplicate completion incident

At 09:00:00 worker-a claimed job-17. At 09:00:03 its lease renewal took 240 ms.
At 09:00:03 the coordinator reported the lease expired. At 09:00:04 worker-b
claimed job-17. At 09:00:05 worker-a recorded completion, followed 80 ms later
by worker-b. The downstream audit contains two completion notifications.

Constraints: leases last 200 ms; renewal normally begins every 100 ms; handler
work may take 500 ms; the coordinator clock is authoritative.
