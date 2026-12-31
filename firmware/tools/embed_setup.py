## @file embed_setup.py
"""Embed the isolated first-boot pages and illustrations used by the hub."""

import html
import json
from pathlib import Path
import sys

from web_sources import browser_assets


def cpp_text(text):
    """Keep authored HTML, SVG and script literal without allocating at runtime."""
    delimiter = "FCPLCN_SETUP"
    if f'){delimiter}"' in text or "\0" in text:
        raise ValueError("Setup asset contains an unsupported raw string delimiter or NUL")
    return f'R"{delimiter}({text}){delimiter}"'


## @brief Embed the isolated first-boot pages and illustrations used by the hub.
def main():
    setup, illustration_dir, favicon, product_path, output = map(Path, sys.argv[1:6])
    model_ids = sys.argv[6:]
    with browser_assets(setup) as assets:
        embed(assets, illustration_dir, favicon, product_path, output, model_ids)


## @brief Encode the selected browser assets in a C++ header for the firmware build.
def embed(setup, illustration_dir, favicon, product_path, output, model_ids):
    product = json.loads(product_path.read_text(encoding="utf-8"))
    header = ["#pragma once", "#include <string_view>", "", "namespace fcplcn::setup_assets {"]
    for symbol, filename in (
        ("login_html", "login.html"),
        ("board_html", "board.html"),
        ("setup_css", "setup.css"),
        ("setup_js", "setup.js"),
    ):
        source = (setup / filename).read_text(encoding="utf-8")
        if filename.endswith(".html"):
            source = source.replace("__PRODUCT_NAME__", html.escape(product["name"]))
            source = source.replace("__PRODUCT_FULL_NAME__", html.escape(product["fullName"]))
        header.append(f"inline constexpr std::string_view {symbol} = {cpp_text(source)};")
    favicon_svg = cpp_text(favicon.read_text(encoding="utf-8"))
    header.append(f"inline constexpr std::string_view favicon_svg = {favicon_svg};")
    header.append("inline constexpr std::string_view board_svg(std::string_view id) {")
    for board_id in model_ids:
        svg = (illustration_dir / f"{board_id}.svg").read_text(encoding="utf-8")
        header.append(f"    if (id == {cpp_text(board_id)}) return {cpp_text(svg)};")
    header.extend(["    return {};", "}", "}  // namespace fcplcn::setup_assets"])
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text("\n".join(header) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
