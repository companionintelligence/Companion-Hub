# Shared Hub controls feedback

[Session worksheet](2026-12-31-hub-shared-ui.md)

Production assets with fixture responses kept the theme, data and typography identical across the screenshot pairs. The browser checks also caught a small vertical offset between input and select labels. Checking their bounding rectangles identified the extra baseline space around an inline label.

When adding named Tailwind utilities, test their combinations in `cn`. A custom type scale can otherwise be mistaken for a text color and disappear when a caller changes the color.
