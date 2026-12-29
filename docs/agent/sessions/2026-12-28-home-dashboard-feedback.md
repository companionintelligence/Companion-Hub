# Hub Home feedback

[Session worksheet](2026-12-28-home-dashboard.md)

A local fixture for the built SPA made it possible to check both widths and failed polling without modifying a running Hub. The existing guest and retry tests helped identify behavior shared between the two dashboards. The retry mock originally included an app name the real button omitted. Keeping the accessible name in the shared control’s own test now covers that difference.

The repository test command stops when a package fails. Running the frontend independently with four workers produced a complete result. Comparing the failing backend and CLI cases with the starting commit helped separate them from the dashboard changes.
