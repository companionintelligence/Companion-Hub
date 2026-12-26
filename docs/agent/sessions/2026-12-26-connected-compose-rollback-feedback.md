# Connected Compose rollback feedback

The existing fixture supplied a reproducible authenticated bundle and a concrete
failure to recover from. Comparing the generated Compose YAML and inspecting the
replacement container made the rollback evidence independently checkable.

The isolated runner needed the Compose v2 client and an explicit rootless socket.
Record those runtime details with the three source commits when reviewing the
connected workflow.
