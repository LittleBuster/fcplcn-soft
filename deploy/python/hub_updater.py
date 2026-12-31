#!/usr/bin/env python3
## @file hub_updater.py
"""Compatibility entrypoint for previously installed hub services."""

from web_updater import WebUpdater, main as run_worker


## @brief Keep the legacy two-argument updater interface for existing hubs.
class HubUpdater(WebUpdater):
    ## @brief Restrict the shared update worker to a hub installation.
    def __init__(self, state, runner):
        super().__init__(state, runner, "hub")


## @brief Accept the original service arguments without exposing a role switch.
def main(argv=None):
    return run_worker(argv, hub_only=True)


if __name__ == "__main__":
    main()
