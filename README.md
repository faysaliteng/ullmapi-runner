# ullmapi-runner

Runs ullmapi "Computer" tasks on Render Workflows. Each task run starts a fresh instance, connects out
to ullmapi, runs the commands it is given in `/work`, and returns output plus the files they made.

Node mode (a machine that stays connected, e.g. an office laptop or a customer server): see
`install-node.sh`. Each task runs in its own container on a firewalled network.

Render setup (per account): New > Workflow, connect this repo, Language **Docker**, Start Command
`npm start`, plan flex. The task slug is `<workflow-slug>/computer`. Create an API key and add
`<task-slug>|<api-key>` to `RENDER_RUNNERS` (comma-separated) in `/etc/ullmapi/env` on the server.
