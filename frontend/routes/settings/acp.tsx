import { createFileRoute } from "@tanstack/react-router";
import { AcpSettingsPanel } from "../../components/settings/AcpSettingsPanel";

export const Route = createFileRoute("/settings/acp")({
	component: AcpSettingsPanel,
});