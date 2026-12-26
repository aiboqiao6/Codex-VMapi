import { useState } from 'react'
import { VIEW_TITLES } from '@/config/nav'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PageHeader } from '@/components/page-header'
import { OnboardFlow } from './onboard-flow'
import { VmPackageImportCard } from './vm-package-card'

export function ImportPage() {
  return (
    <PageHeader
      title={VIEW_TITLES.import}
      description='从一台空槽到可调度：建槽、绑出口、导入账号、初装。'
    >
      <ImportContent />
    </PageHeader>
  )
}

export function ImportContent({
  initialTab = 'onboard',
  compact = false,
}: {
  initialTab?: 'onboard' | 'package'
  compact?: boolean
}) {
  const [tab, setTab] = useState(initialTab)
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => setTab(value as 'onboard' | 'package')}
      className={compact ? 'gap-3' : 'max-w-6xl gap-6'}
    >
      <TabsList>
        <TabsTrigger value='onboard'>上线一台</TabsTrigger>
        <TabsTrigger value='package'>导入 JSON 包</TabsTrigger>
      </TabsList>
      <TabsContent value='onboard'>
        <OnboardFlow compact={compact} />
      </TabsContent>
      <TabsContent value='package' className='max-w-2xl'>
        <VmPackageImportCard />
      </TabsContent>
    </Tabs>
  )
}
