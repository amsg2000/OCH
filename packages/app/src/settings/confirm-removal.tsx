import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogFooter, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { useLanguage } from "@/runtime/i18n/language"

// What is removed leaves its list as soon as the removal starts, so the dialog closes before the request settles.
export function DialogConfirmRemoval(props: {
  title: string
  description: string
  action: string
  onConfirm: () => void
}) {
  const dialog = useDialog()
  const language = useLanguage()

  const confirm = () => {
    if (dialog.closing) return
    dialog.close()
    props.onConfirm()
  }

  return (
    <Dialog fit>
      <DialogHeader hideClose>
        <DialogTitleGroup title={props.title} description={props.description} />
      </DialogHeader>
      <DialogFooter>
        <Button variant="ghost" autofocus disabled={dialog.closing} onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button variant="danger" disabled={dialog.closing} onClick={confirm}>
          {props.action}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}
