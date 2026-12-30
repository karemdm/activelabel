from activelabel.core.network import needs_token


def test_only_loopback_addresses_need_no_token() -> None:
    for host in ("127.0.0.1", "localhost", "LOCALHOST", "::1", "[::1]"):
        assert not needs_token(host), host
    for host in ("0.0.0.0", "192.168.0.5", "my-pc.local"):
        assert needs_token(host), host
