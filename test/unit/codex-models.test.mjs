import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  clearModelsCache,
  isCodexCatalogModel,
  listOfficialModels,
  seedModelCatalog,
  validateOfficialModel,
} from '../../src/lib/protocol/models.mjs'
import { parseChatgptModelIds, parseCodexModelCatalog } from '../../src/lib/protocol/codex-models.mjs'

test('catalog treats gpt prefix as Codex family', () => {
  assert.equal(isCodexCatalogModel('gpt-5.4'), true)
  assert.equal(isCodexCatalogModel('gpt-5.6-sol'), true)
  assert.equal(isCodexCatalogModel('claude-sonnet-5'), false)
  assert.equal(isCodexCatalogModel('codex-mini'), false)
})

test('validateOfficialModel is Claude catalog and does not accept gpt', () => {
  clearModelsCache()
  assert.equal(validateOfficialModel('gpt-5.4').ok, false)
  assert.equal(validateOfficialModel('gpt-4o').ok, false)
  clearModelsCache()
})

test('listOfficialModels no longer mixes GPT ids', () => {
  clearModelsCache()
  seedModelCatalog()
  assert.equal(
    listOfficialModels().some((m) => m.id.startsWith('gpt')),
    false,
  )
  clearModelsCache()
})

test('parseCodexModelCatalog uses official slug/display_name and drops luna-wm', () => {
  const models = parseCodexModelCatalog({
    models: [
      { slug: 'gpt-5.6', display_name: 'GPT-5.6' },
      { slug: 'gpt-5.4-mini', display_name: 'GPT-5.4 Mini' },
      { slug: 'gpt-6-sol', display_name: 'GPT-6 Sol' },
      { slug: 'gpt-6-luna', display_name: 'GPT-6 Luna' },
      { slug: 'gpt-5.6-luna-wm', display_name: 'Luna' },
      { slug: 'whisper-1' },
      { slug: 'claude-sonnet-5' },
    ],
  })
  assert.deepEqual(
    models.map((m) => m.id),
    ['gpt-5.6', 'gpt-5.4-mini', 'gpt-6-sol', 'gpt-6-luna'],
  )
  assert.equal(models[0].display_name, 'GPT-5.6')
  assert.deepEqual(parseChatgptModelIds({ models: [{ slug: 'gpt-5.6' }] }), ['gpt-5.6'])
})







test('parseCodexModelCatalog keeps whitelisted catalog metadata', () => {
  const [row] = parseCodexModelCatalog({
    models: [
      {
        slug: 'gpt-6-luna',
        display_name: 'GPT-6 Luna',
        description: '  Fast everyday model  ',
        priority: 3,
        visibility: 'list',
        context_window: 272000,
        max_context_window: 1000000,
        default_reasoning_level: 'medium',
        supported_reasoning_levels: [{ effort: 'low', description: 'x' }, { effort: 'high' }, { effort: 'low' }],
        service_tiers: [{ id: 'priority', name: 'fast', description: 'Faster' }],
        input_modalities: ['text', 'image'],
        supports_search_tool: true,
        supports_parallel_tool_calls: false,
        supported_in_api: true,
        base_instructions: 'secret prompt',
        shell_type: 'local',
      },
    ],
  })
  assert.deepEqual(row.catalog, {
    description: 'Fast everyday model',
    priority: 3,
    visibility: 'list',
    context_window: 272000,
    max_context_window: 1000000,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: ['low', 'high'],
    service_tiers: [{ id: 'priority', name: 'fast', description: 'Faster' }],
    input_modalities: ['text', 'image'],
    supports_search_tool: true,
    supports_parallel_tool_calls: false,
    supported_in_api: true,
  })
})

test('parseCodexModelCatalog drops bad metadata fields but keeps the model', () => {
  const [row] = parseCodexModelCatalog({
    models: [
      {
        slug: 'gpt-6-sol',
        display_name: 'GPT-6 Sol',
        description: 'x'.repeat(5000),
        priority: 1.5,
        visibility: 'everywhere',
        context_window: 2000000,
        max_context_window: 1000000,
        supported_reasoning_levels: 'high',
        service_tiers: [{ id: 'priority' }, { id: 'flex', name: 'flex' }],
        input_modalities: ['text', 42],
        supports_search_tool: 'yes',
      },
    ],
  })
  assert.equal(row.id, 'gpt-6-sol')
  assert.deepEqual(row.catalog, {
    service_tiers: [{ id: 'flex', name: 'flex' }],
    input_modalities: ['text'],
  })
})

test('parseCodexModelCatalog rejects non-positive context windows', () => {
  const [row] = parseCodexModelCatalog({
    models: [{ slug: 'gpt-6-sol', display_name: 'GPT-6 Sol', context_window: 0, max_context_window: -5 }],
  })
  assert.deepEqual(row.catalog, {})
})
