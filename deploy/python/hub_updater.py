#!/usr/bin/env python3
"""Compatibility entrypoint for previously installed hub services."""
from web_updater import WebUpdater, main as run_worker


class HubUpdater(WebUpdater):
    def __init__(self, state, runner):
        super().__init__(state, runner, "hub")


def main(argv=None):
    return run_worker(argv, hub_only=True)


if __name__ == "__main__":
    main()
