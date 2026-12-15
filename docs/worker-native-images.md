# Native image generation in workers

Use a worker brief that specifies the image and an explicit output path.
The acceptance check is the file itself: run `file` on the requested
output and confirm it is PNG image data. Verify both a workspace path
and a path in Sulla Files. A text response or an SVG renamed to PNG
does not satisfy this check.

Verify native generation on the same provider session and model used
by the worker, not just by checking a CLI feature flag. Keep provider
authentication in the provider's own sign-in flow; do not include
credentials in a brief. Verify a text-only brief still works and that
an image request without image access reports the limitation clearly.
