import { TabsContent } from '@/components/ui/tabs'
import { VmStatusBoard, type VmStatusBoardProps } from './detail-status-board'

export function VmOverviewTab(props: VmStatusBoardProps) {
  return (
    <TabsContent value="overview" className="space-y-3 pt-3">
      <VmStatusBoard {...props} />
    </TabsContent>
  )
}
