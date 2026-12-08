"""Custom firmware sources: repo parsing, picking a release, matching the radio's version."""
from custom_components.meshcore_chat.firmware_sources import matches, parse_repo, pick_release, version_token


def rel(tag, when, pre=False, name=None):
    return {"tag_name": tag, "name": name or tag, "published_at": when, "prerelease": pre, "draft": False}


def test_parse_repo():
    assert parse_repo("ACETyr/MeshCore") == "ACETyr/MeshCore"
    assert parse_repo("https://github.com/m0urs/MeshCore/releases") == "m0urs/MeshCore"
    assert parse_repo("github.com/a/b.git") == "a/b"
    assert parse_repo("not a repo") is None
    assert parse_repo("a/b/c d") is None


def test_role_labelled_repo_picks_this_role():
    rs = [rel("companion-v1.16.0", "2026-06-02"), rel("repeater-v1.16.0.fwdfilter3", "2026-06-01"),
          rel("room-server-v1.16.0", "2026-06-03")]
    assert pick_release(rs, "repeater", False)["tag_name"] == "repeater-v1.16.0.fwdfilter3"
    assert pick_release(rs, "companion", False)["tag_name"] == "companion-v1.16.0"
    assert pick_release(rs, "room", False)["tag_name"] == "room-server-v1.16.0"


def test_unlabelled_repo_takes_newest_and_skips_prereleases_unless_asked():
    rs = [rel("v1.16_0726", "2026-07-26"), rel("v1.16_0802", "2026-08-02"), rel("v1.17_0901", "2026-09-01", pre=True)]
    assert pick_release(rs, "repeater", False)["tag_name"] == "v1.16_0802"
    assert pick_release(rs, "repeater", True)["tag_name"] == "v1.17_0901"


def test_matches_the_reported_version():
    assert version_token("repeater-v1.16.0.fwdfilter3", "repeater") == "1.16.0.fwdfilter3"
    assert matches("v1.16.0.fwdfilter3-ab12cd", "repeater-v1.16.0.fwdfilter3", "repeater") is True
    assert matches("v1.16.0-ab12cd", "repeater-v1.16.0.fwdfilter3", "repeater") is False
    assert matches("1.16_0802", "v1.16_0802", "repeater") is True
    assert matches("v1.18.0.mups3", "mups18-3", "companion") is False  # names it differently: just shown, not judged
    assert matches(None, "v1.16.0", "repeater") is None
    assert matches("v1", "Cairn", "repeater") is None  # no number to compare
