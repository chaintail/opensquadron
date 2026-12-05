#!/usr/bin/env python3
"""Unit tests for App/Shell/Scripts/registry.py."""

import tempfile
import unittest
from pathlib import Path

import registry


class RegistryTests(unittest.TestCase):
    def test_discovers_named_feature_files_in_sorted_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("Proposals", "Assets", "Settings"):
                folder = root / "Features" / name
                folder.mkdir(parents=True)
                (folder / f"{name}Feature.swift").write_text(
                    f"public struct {name}Feature: Feature {{}}\n",
                    encoding="utf-8",
                )
            self.assertEqual(
                registry.features(root),
                ["AssetsFeature", "ProposalsFeature", "SettingsFeature"],
            )

    def test_rejects_missing_named_feature_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "Features" / "Home"
            folder.mkdir(parents=True)
            (folder / "Feature.swift").write_text(
                "struct HomeFeature: Feature {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(registry.Problem) as ctx:
                registry.features(root)
            self.assertIn("HomeFeature.swift", str(ctx.exception))

    def test_rejects_feature_file_missing_expected_type(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "Features" / "Home"
            folder.mkdir(parents=True)
            (folder / "HomeFeature.swift").write_text(
                "struct WrongFeature: Feature {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(registry.Problem) as ctx:
                registry.features(root)
            self.assertIn("HomeFeature.swift must declare HomeFeature", str(ctx.exception))

    def test_rejects_lowercase_feature_folder_name(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "Features" / "home"
            folder.mkdir(parents=True)
            (folder / "homeFeature.swift").write_text(
                "struct homeFeature: Feature {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(registry.Problem) as ctx:
                registry.features(root)
            self.assertIn("UpperCamelCase", str(ctx.exception))

    def test_discovers_named_panel_files_in_schema_order(self) -> None:
        order = ["venue", "intel", "why"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for pid, type_name in (("why", "WhyPanel"), ("venue", "VenuePanel")):
                folder = root / "Panels" / pid
                folder.mkdir(parents=True)
                (folder / f"{type_name}.swift").write_text(
                    f"struct {type_name}: DetailPanel {{}}\n",
                    encoding="utf-8",
                )
            self.assertEqual(
                registry.panels(root, order),
                ["VenuePanel", "WhyPanel"],
            )

    def test_rejects_missing_named_panel_file(self) -> None:
        order = ["venue", "intel", "why"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "Panels" / "venue"
            folder.mkdir(parents=True)
            (folder / "Panel.swift").write_text(
                "struct VenuePanel: DetailPanel {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(registry.Problem) as ctx:
                registry.panels(root, order)
            self.assertIn("VenuePanel.swift", str(ctx.exception))

    def test_rejects_unknown_panel_folder(self) -> None:
        order = ["venue", "intel", "why"]
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "Panels" / "other"
            folder.mkdir(parents=True)
            (folder / "OtherPanel.swift").write_text(
                "struct OtherPanel: DetailPanel {}\n",
                encoding="utf-8",
            )
            with self.assertRaises(registry.Problem) as ctx:
                registry.panels(root, order)
            self.assertIn("not a DetailPanelId", str(ctx.exception))

    def test_repo_app_registry_generates_all_features(self) -> None:
        text = registry.registry_text()
        for expected in (
            "AssetsFeature()",
            "ConnectFeature()",
            "HomeFeature()",
            "ProposalDetailFeature()",
            "ProposalsFeature()",
            "SettingsFeature()",
            "SignFeature()",
            "SquadronsFeature()",
        ):
            self.assertIn(expected, text)


if __name__ == "__main__":
    unittest.main()
