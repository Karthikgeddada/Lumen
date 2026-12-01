# Root conftest for the parse sidecar's test suite.
#
# Without a conftest.py here, pytest (invoked as the console script) only
# puts the tests/ directory on sys.path — not this package root — so the
# tests' `import main` fails collection on CI (exit 2) even though
# `python -m pytest` works locally. A conftest.py at the root makes pytest
# treat this directory as the insertion point, fixing the import under any
# invocation style.
#
# Run:  cd backend/python-pipelines && python -m pytest -q
