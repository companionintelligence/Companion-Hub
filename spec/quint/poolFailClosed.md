# Pool fail-closed model

## Story: Route inference without an open cloud door

As the appliance owner, I want a request to use a local backend when one is up, and to fail closed when local is down and cloud fallback is off.

### A local route means a local backend is up

### A cloud route means fallback is allowed and local is down

### A closed route means both are unavailable

The model is [poolFailClosed.qnt](poolFailClosed.qnt). `quint run` and `quint verify` at 8 steps hold for seed 1. The vitest check stays on `pool-fail-closed`.
