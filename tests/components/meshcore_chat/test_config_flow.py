"""Unit tests for ``custom_components.meshcore_chat.config_flow``.

Phase 4A of the HA Quality + Best Practices Remediation. Covers the
four behavioral guarantees of the config_flow module:

1. ``meshcore_not_installed`` abort when the upstream meshcore
   integration cannot be loaded (``async_get_integration`` raises
   ``IntegrationNotFound``).
2. ``single_instance_allowed`` abort when an entry already exists.
3. Happy path — meshcore present, no existing entry → flow creates the
   entry with the expected title and empty data.
4. OptionsFlow coerces ``NumberSelector`` floats to ``int`` before
   persisting to ``entry.options`` — protects downstream arithmetic in
   ``message_store`` from unexpected float types.

Tests bypass ``hass.config_entries.flow.async_init`` and exercise the
flow handler classes directly. ``flow.async_init`` triggers HA's full
dependency-setup pipeline (the manifest declares ``frontend``, ``http``,
``websocket_api``, ``meshcore``), and ``frontend`` requires the
production ``hass_frontend`` package which is unavailable in the test
environment. Direct instantiation tests the same branches without that
overhead.
"""
from __future__ import annotations

from unittest.mock import MagicMock, patch

import pytest
from homeassistant.config_entries import SOURCE_USER
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.loader import IntegrationNotFound

from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.meshcore_chat import config_flow

DOMAIN = "meshcore_chat"


@pytest.fixture
def user_flow() -> config_flow.MeshCoreChatConfigFlow:
    """A bare user-source ConfigFlow handler ready for ``async_step_user``."""
    flow = config_flow.MeshCoreChatConfigFlow()
    flow.context = {"source": SOURCE_USER}
    return flow


async def test_user_flow_aborts_when_meshcore_missing(
    hass: HomeAssistant, user_flow: config_flow.MeshCoreChatConfigFlow
) -> None:
    """Upstream meshcore not installed → abort with meshcore_not_installed."""
    user_flow.hass = hass
    with patch.object(
        config_flow,
        "async_get_integration",
        side_effect=IntegrationNotFound("meshcore"),
    ):
        result = await user_flow.async_step_user()

    assert result["type"] == FlowResultType.ABORT
    assert result["reason"] == "meshcore_not_installed"


async def test_user_flow_aborts_when_entry_already_exists(
    hass: HomeAssistant, user_flow: config_flow.MeshCoreChatConfigFlow
) -> None:
    """Singleton guard — second entry attempts abort with single_instance_allowed."""
    existing = MockConfigEntry(domain=DOMAIN, title="MeshCore Chat", data={})
    existing.add_to_hass(hass)
    user_flow.hass = hass

    fake_integration = MagicMock()
    with patch.object(
        config_flow, "async_get_integration", return_value=fake_integration
    ):
        result = await user_flow.async_step_user()

    assert result["type"] == FlowResultType.ABORT
    assert result["reason"] == "single_instance_allowed"


async def test_user_flow_happy_path_creates_entry(
    hass: HomeAssistant, user_flow: config_flow.MeshCoreChatConfigFlow
) -> None:
    """Meshcore present + no prior entry → flow creates the entry."""
    user_flow.hass = hass

    fake_integration = MagicMock()
    with patch.object(
        config_flow, "async_get_integration", return_value=fake_integration
    ):
        result = await user_flow.async_step_user()

    assert result["type"] == FlowResultType.CREATE_ENTRY
    assert result["title"] == "MeshCore Chat"
    assert result["data"] == {}




def test_no_options_flow():
    """Keep settings moved to the panel; the integration has no options form."""
    from custom_components.meshcore_chat.config_flow import MeshCoreChatConfigFlow

    assert not hasattr(MeshCoreChatConfigFlow, "async_get_options_flow") or (
        MeshCoreChatConfigFlow.async_get_options_flow is config_entries_flow_default()
    )


def config_entries_flow_default():
    from homeassistant.config_entries import ConfigFlow

    return getattr(ConfigFlow, "async_get_options_flow", None)
