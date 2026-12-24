# Releasing

How a release is published, for example **v0.9.0**. The version is never typed in the code: it is read from
the git tag (setuptools-scm, `[tool.setuptools_scm]` in pyproject.toml), and a build between two releases
carries the number of the last tag. The CI accepts a wheel of version `0.0` only while the repository has no
`v*` tag at all.

## Once

- In **Settings > Environments**, create the environment `release` and add the owner as a required
  reviewer, so the draft release waits for an approval.
- On [pypi.org](https://pypi.org), so that `pip install activelabel` works, add a **pending publisher** (Trusted
  Publishing; no API token is created or stored). Sign in, open **Your account > Publishing**, and in
  *Add a new pending publisher* fill in: PyPI project name `activelabel`, owner `karemdm`, repository name
  `activelabel`, workflow name `release.yml`, environment name `pypi`. The first upload then creates the project.
- In **Settings > Environments**, create the environment `pypi` (the workflow job of the same name uses it).
  Optionally add the owner as a required reviewer.

## Each release

1. **Check `main`.** The last CI run of `main` is green, and the issues labelled `bloqueia-release` are
   closed. A red `main` also has an open issue "CI is red on main".
2. **Update CHANGELOG.md** in a pull request: rename `## Unreleased` to `## 0.9.0 - YYYY-MM-DD`, add an
   empty `## Unreleased` above it and move the entries of the release under the new heading. Merge it.
3. **Tag the merge commit of `main`** (the owner, or the team with the owner's standing approval, as each feature lands on `main`):

   ```bash
   git switch main
   git pull
   git tag -a v0.9.0 -m "ActiveLabel 0.9.0"
   git push origin v0.9.0
   ```

4. **Wait for the `release` workflow** (Actions tab). It stops unless the tag is a commit of `main`, runs the
   whole CI on the tagged commit (a red CI stops it before the build), then builds the wheel and the sdist, checks that their
   version is exactly `0.9.0`, installs the wheel on Linux and Windows and starts the server, then
   waits for the approval of the `release` environment and creates a **draft** release with both files
   and the notes grouped by label (`.github/release.yml`). Once the draft exists, the `pypi` job uploads the
   same two files to PyPI with Trusted Publishing.
5. **Review the draft** in **Releases**: read the notes, download the wheel and try it in a new virtual
   environment (`python -m pip install "./activelabel-0.9.0-py3-none-any.whl"`, then `activelabel serve`).
   Publish the draft. The README tells users to run `pip install activelabel`, or to install the wheel of the
   latest release.

## When something goes wrong

- **The workflow failed before the draft:** nothing was published (the `pypi` job runs after the draft). Fix the problem on `main`, then move the
  tag to the new commit: `git tag -d v0.9.0`, `git push origin :refs/tags/v0.9.0`, and tag again (step 3).
- **The draft is wrong:** delete the draft (not published, so nobody saw it) and the tag, then start again.
- **The `pypi` job failed:** the draft already exists. Check the pending publisher (the four values above must match
  exactly), then re-run the failed job in the Actions tab. A file uploaded to PyPI can never be replaced.
- **A published release is wrong:** do not move its tag. Fix it on `main` and release the next patch
  version (v0.9.1).

The version numbers follow [Semantic Versioning](https://semver.org/): while it is 0.x, a new feature or a
change in the workspace format raises the minor number (0.10.0) and a fix raises the patch number (0.9.1).
