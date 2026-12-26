import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/_authenticated/database')({
  beforeLoad: () => {
    throw redirect({ to: '/vm' })
  },
})
