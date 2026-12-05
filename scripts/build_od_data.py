"""
Pre-processes the ODM CSVs into per-origin JSON files for the web app, one
folder per year.

Outputs:
  docs/stations.json               - station reference data (name, lat, lng)
  docs/od-data/{year}/{TLC}.json   - per-origin OD pairs for that year, sorted by journeys desc
  docs/meta.json                   - the years built, oldest first
  docs/lines.json                  - named line -> ordered station TLCs (from scripts/lines_source.json)

By default, builds every file matching data/ODM_for_RDM_*.csv. To build only
some years, pass --odm-file once per file:

  python scripts/build_od_data.py --odm-file ODM_for_RDM_2025-26.csv

Years already built but not named this run are left in place, and stay listed
in meta.json.
"""

#imports###############################################
import argparse
import csv
import json
import re
import shutil
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
DOCS_DIR = ROOT / "docs"
OD_DIR = DOCS_DIR / "od-data"
LINES_SOURCE = ROOT / "scripts" / "lines_source.json"

#windows device names that cannot be used as filenames; prefix with _ to avoid
_WIN_RESERVED = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(10)),
    *(f"LPT{i}" for i in range(10)),
}

_YEAR_PATTERN = re.compile(r"^\d{4}-\d{2}$")


#helpers###############################################
def safe_filename(tlc: str) -> str:

    """
    Prefix a TLC with `_` if it collides with a reserved Windows device name.

    Args:
        tlc: Three-letter station code.

    Returns:
        The TLC unchanged, or `_`-prefixed if reserved.
    """

    return f"_{tlc}" if tlc.upper() in _WIN_RESERVED else tlc


def find_odm_files(explicit_names: list[str] | None) -> list[Path]:

    """
    Resolve the ODM CSVs to build from.

    Args:
        explicit_names: Filenames (relative to `data/`) or absolute paths from
            `--odm-file`. If `None`, uses every `ODM_for_RDM_*.csv` in `data/`.

    Returns:
        Paths to the ODM CSVs.

    Raises:
        SystemExit: If a named file doesn't exist, or auto-detection finds none.
    """

    if explicit_names:
        paths = [Path(n) if Path(n).is_absolute() else DATA_DIR / n for n in explicit_names]
        missing = [p for p in paths if not p.is_file()]
        if missing:
            sys.exit("ODM file(s) not found:\n  " + "\n  ".join(str(p) for p in missing))
        return paths

    candidates = sorted(DATA_DIR.glob("ODM_for_RDM_*.csv"))
    if not candidates:
        sys.exit(
            "No ODM file found in data/. Expected a file matching ODM_for_RDM_*.csv "
            "(e.g. ODM_for_RDM_2025-26.csv). Place the file in data/ or pass "
            "--odm-file <name>."
        )
    return candidates


def parse_odm_year(odm_path: Path) -> str:

    """
    Pull a `YYYY-YY` year out of the filename, e.g. `ODM_for_RDM_2024-25.csv` -> `2024-25`.

    Raises:
        SystemExit: If the filename holds no such year. The year names the
            output folder and the app's year picker, so it can't be guessed.
    """

    m = re.search(r"(\d{4})-(\d{2})", odm_path.name)
    if not m:
        sys.exit(
            f"Could not read a year from {odm_path.name}. Rename it to the "
            "ODM_for_RDM_YYYY-YY.csv pattern, e.g. ODM_for_RDM_2025-26.csv."
        )
    return f"{m.group(1)}-{m.group(2)}"


def load_stations() -> dict[str, dict]:

    """
    Read station reference data out of `data/stations.csv`.

    Returns:
        `{tlc: {"n": name, "la": lat, "lo": lng}}`, skipping rows with
        missing or unparseable coordinates.
    """

    stations = {}

    with open(DATA_DIR / "stations.csv", encoding = "utf-8") as f:
        for row in csv.DictReader(f):
            tlc = row["crsCode"].strip()
            try:
                stations[tlc] = {
                    "n": row["stationName"].strip(),
                    "la": round(float(row["lat"]), 5),
                    "lo": round(float(row["long"]), 5),
                }
            except ValueError:
                pass  #skip rows with missing coords

    return stations


def build_od_data(odm_path: Path) -> dict[str, list]:

    """
    Group the ODM CSV into per-origin destination/journey pairs.

    Args:
        odm_path: Path to the ODM CSV.

    Returns:
        `{origin_tlc: [[dest_tlc, journeys], ...]}`, unsorted.
    """

    od = defaultdict(list)
    total = 0

    with open(odm_path, encoding = "utf-8") as f:
        for row in csv.DictReader(f):
            od[row["origin_tlc"].strip()].append(
                [row["destination_tlc"].strip(), int(row["journeys"])]
            )
            total += 1
            if total % 200_000 == 0:
                print(f"  {total:,} rows processed...")

    print(f"  {total:,} total OD pairs across {len(od)} origins")
    return od


def write_od_data(od: dict[str, list], year: str) -> None:

    """
    Write one JSON file per origin into `docs/od-data/{year}/`, replacing
    whatever that year's folder held before so no stale station lingers.
    """

    out_dir = OD_DIR / year
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents = True)

    for origin, pairs in od.items():
        pairs.sort(key = lambda x: x[1], reverse = True)
        (out_dir / f"{safe_filename(origin)}.json").write_text(json.dumps(pairs, separators = (",", ":")))

    print(f"  Written {len(od)} origin files to docs/od-data/{year}/")


def built_years() -> list[str]:

    """Every year folder under `docs/od-data/`, oldest first."""

    if not OD_DIR.is_dir():
        return []
    return sorted(p.name for p in OD_DIR.iterdir() if p.is_dir() and _YEAR_PATTERN.match(p.name))


def build_lines(stations: dict[str, dict]) -> dict[str, list]:

    """
    Filter the curated line definitions down to stations that actually exist.

    Args:
        stations: `{tlc: {...}}` as returned by `load_stations()`.

    Returns:
        `{line_name: [tlc, ...]}`, in the source file's route order, skipping
        any line left with fewer than 2 known stations.
    """

    if not LINES_SOURCE.is_file():
        print(f"No line definitions found at {LINES_SOURCE.relative_to(ROOT)}; skipping lines.json")
        return {}

    raw = json.loads(LINES_SOURCE.read_text(encoding = "utf-8"))
    lines = {}
    dropped_total = 0

    for name, tlcs in raw.items():
        kept = [tlc for tlc in tlcs if tlc in stations]
        dropped_total += len(tlcs) - len(kept)
        if len(kept) >= 2:
            lines[name] = kept
        else:
            print(f"  Skipping '{name}': fewer than 2 known stations")

    if dropped_total:
        print(f"  Dropped {dropped_total} station code(s) not found in stations.csv")

    return dict(sorted(lines.items()))


#entry point###############################################
def main():

    parser = argparse.ArgumentParser(
        description = __doc__,
        formatter_class = argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "--odm-file",
        action = "append",
        help = "ODM CSV filename, relative to data/ (or an absolute path). Repeat "
               "for several years. If omitted, builds every ODM_for_RDM_*.csv in data/.",
    )
    args = parser.parse_args()

    odm_paths = find_odm_files(args.odm_file)
    years = [parse_odm_year(p) for p in odm_paths]
    if len(set(years)) < len(years):
        sys.exit(f"Two ODM files share a year: {', '.join(p.name for p in odm_paths)}")

    print("Loading stations...")
    stations = load_stations()
    DOCS_DIR.mkdir(exist_ok = True)
    (DOCS_DIR / "stations.json").write_text(json.dumps(stations, separators = (",", ":")))
    print(f"Written stations.json ({len(stations)} stations)")

    print("Building line definitions...")
    lines = build_lines(stations)
    (DOCS_DIR / "lines.json").write_text(json.dumps(lines, separators = (",", ":")))
    print(f"Written lines.json ({len(lines)} lines)")

    for odm_path, year in zip(odm_paths, years):
        print(f"Processing {odm_path.name} as {year} (this takes ~30s)...")
        write_od_data(build_od_data(odm_path), year)

    all_years = built_years()
    (DOCS_DIR / "meta.json").write_text(json.dumps({"years": all_years}))
    print(f"Written meta.json (years: {', '.join(all_years)})")

    print("Done.")


if __name__ == "__main__":
    main()
