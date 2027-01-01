# The door's job kinds, on a Windows GitHub runner

The door contract is frozen in BOB-CONTRACT.md's sibling message: POST /ask, GET /ask/<id>, and a
plain GET for the artifact. These scripts are what runs inside the runner for each kind. They take
the job's JSON payload as a file and write one artifact; the workflow uploads it and reports the
size and sha256 back to the door.

| kind | script | what it needs | install as a build step |
|---|---|---|---|
| zip | zip.ps1 | nothing (Compress-Archive ships with Windows) | none |
| pdf_read | pdf_read.py | Python 3 (ships on the runner) + pypdf | `python -m pip install pypdf` |
| letter_pdf | doc_to_pdf.ps1 | LibreOffice | `choco install libreoffice-fresh -y` |
| doc_pdf | doc_to_pdf.ps1 | LibreOffice | `choco install libreoffice-fresh -y` |
| blender3d | not here yet | Blender 4.x portable + a CC0 HDRI | download the zip, expand, run `blender -b --python scene.py` |

Each script prints `ARTIFACT <path> <bytes>` on success and exits non-zero with a plain reason on
failure, so the workflow can post `state: failed` with that reason instead of an empty file.

The sandbox runner in jobs/bob_runner.py keeps the same kinds as the fallback, so a lane that is
down does not take the door with it.
