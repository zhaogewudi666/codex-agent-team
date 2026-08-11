# Relay runtime

Relay receives bounded jobs, starts one adapter, and exposes terminal receipts.
The service must remain restart-safe, must not infer acceptance from process exit,
and must allow two independent request handlers to operate concurrently.

The current deployment uses one Node.js process. A future deployment may use
multiple processes, but no database or queue service may be introduced for this
exercise.
