# Draft: offline export

Users can export a workspace for offline review and later import it. Exports
should be small, secure, and quick. Imports should preserve useful history and
avoid surprising overwrites. Large workspaces may contain attachments. An
export can be moved between macOS, Linux, and Windows.

The first release supports one workspace per file. Existing workspace IDs may
already exist on the destination. The application currently stores notes,
labels, attachments, and a revision number. Product wants progress feedback and
a clear recovery path when an operation is interrupted.
