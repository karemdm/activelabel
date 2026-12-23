from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient

from activelabel.web.core import pages


def test_language_switch_links_change_the_language_in_place():
    app = FastAPI()
    app.include_router(pages.router)
    app.mount("/static", StaticFiles(directory=pages.STATIC_DIR), name="static")
    client = TestClient(app)
    page = client.get("/projects/1?lang=en").text
    # the header links carry the language code: shell/language.js swaps the texts in place
    assert 'href="?lang=pt"' in page and 'data-lang="pt"' in page
    assert 'data-lang="en"' in page and 'aria-current="true"' in page
    # no inline script (CSP): the switch is a module served by the app
    assert "location.pathname" not in page
    assert client.get("/static/js/shell/language.js").status_code == 200


def test_interface_texts_endpoint_gives_the_language_and_remembers_it():
    app = FastAPI()
    app.include_router(pages.router)
    client = TestClient(app)
    answer = client.get("/api/i18n/pt")
    assert answer.status_code == 200
    assert answer.json()["app.name"] and len(answer.json()) > 1000
    assert answer.json() != client.get("/api/i18n/en").json()
    assert "al-lang=pt" in answer.headers["set-cookie"]
    # a refresh without ?lang= keeps the language chosen in place
    again = client.get("/", headers={"cookie": "al-lang=pt"}).text
    assert '<html lang="pt">' in again
    assert client.get("/api/i18n/fr").status_code in (400, 422)
