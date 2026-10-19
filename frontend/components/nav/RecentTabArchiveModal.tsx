import { useArchiveNarrator } from "@frontend/hooks/useNarrator";
import { Z } from "@frontend/lib/z-index";
import { Button, Group, Modal, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";

interface RecentTabArchiveModalProps {
	target: { id: string } | null;
	onClose: () => void;
	onPendingChange?: (pending: boolean) => void;
}

/** 侧栏行按钮与右键菜单共用同一归档确认，失败保留目标供重试。 */
export function RecentTabArchiveModal({
	target,
	onClose,
	onPendingChange,
}: RecentTabArchiveModalProps) {
	const { t } = useTranslation("nav");
	const { t: tn } = useTranslation("narrator");
	const archiveNarrator = useArchiveNarrator();
	const submitting = useRef(false);
	// 归档免二次确认：开启后点一下直接归档，不渲染确认弹窗。
	// 归档本来就可恢复（PATCH /:id/unarchive），弹窗只防误触，不是安全边界。
	const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: api.getSettings });
	const skipConfirm = settings?.agent?.archiveSkipConfirm === true;
	useEffect(() => {
		onPendingChange?.(archiveNarrator.isPending);
	}, [archiveNarrator.isPending, onPendingChange]);
	const confirmArchive = useCallback(async () => {
		if (!target || submitting.current) return;
		submitting.current = true;
		try {
			await archiveNarrator.mutateAsync(target.id);
			onClose();
		} catch {
			notifications.show({ message: t("archiveFailed"), color: "red" });
		} finally {
			submitting.current = false;
		}
	}, [target, archiveNarrator, onClose, t]);
	const close = () => {
		if (!submitting.current) onClose();
	};
	// 免确认模式：目标一出现就直接归档，弹窗不渲染。
	//
	// 放在 effect 而不是渲染期调用，因为 confirmArchive 会发 mutation —— 渲染期发副作用
	// 在 StrictMode 下会重复触发。用 autoArchivedRef 记住"这个 id 已经自动归档过"，
	// 这样即便 confirmArchive 的引用因依赖变化而更新，也不会对同一个目标重复下单。
	const autoArchivedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!skipConfirm || !target) return;
		if (autoArchivedRef.current === target.id) return;
		autoArchivedRef.current = target.id;
		void confirmArchive();
	}, [skipConfirm, target, confirmArchive]);
	if (skipConfirm) return null;
	return (
		<Modal
			opened={!!target}
			onClose={close}
			title={tn("archiveNarrator")}
			centered
			size="sm"
			zIndex={Z.modal}
			closeOnClickOutside={!archiveNarrator.isPending}
			closeOnEscape={!archiveNarrator.isPending}
			withCloseButton={!archiveNarrator.isPending}
		>
			<Text size="sm">{tn("archiveActiveWarning")}</Text>
			<Group justify="flex-end" mt="md">
				<Button variant="default" onClick={close} disabled={archiveNarrator.isPending}>
					{t("cancel")}
				</Button>
				<Button color="orange" loading={archiveNarrator.isPending} onClick={confirmArchive}>
					{tn("confirmArchive")}
				</Button>
			</Group>
		</Modal>
	);
}
