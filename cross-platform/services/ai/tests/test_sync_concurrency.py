import asyncio

import pytest

from notebook_ai.sync import IncomingChange, PushRequest, SyncStore


@pytest.mark.asyncio
async def test_two_writers_and_replay(tmp_path):
    store = SyncStore(f"sqlite+aiosqlite:///{tmp_path / 'sync.db'}")
    await store.create()

    def request(name, version):
        return PushRequest(workspace_id="w", changes=[IncomingChange(
            operation_id=name, entity_type="page", entity_id="p", operation="upsert",
            expected_version=version, payload={"title": name})])

    try:
        first, replay = await asyncio.gather(*(store.push(request("initial", 0)) for _ in range(2)))
        assert first.applied == replay.applied and len(first.applied) == 1
        results = await asyncio.gather(*(store.push(request(name, 1)) for name in ("left", "right")))
        assert sum(len(r.applied) for r in results) == sum(len(r.conflicts) for r in results) == 1
        events = (await store.pull("w", 0, 10)).changes
        assert [e.version for e in events] == [1, 2]
        assert next(r.conflicts[0] for r in results if r.conflicts).current_payload == events[-1].payload
    finally:
        await store.close()
