import { createFileRoute } from '@tanstack/react-router'
import { AccountCardsPage } from '@/features/account-cards'

export const Route = createFileRoute('/_authenticated/account-cards')({
  component: AccountCardsPage,
})
