import { Injectable, NotFoundException } from '@miiajs/core'
import type { __Name__ } from './__file__.types.js'
import type { Create__Name__Input } from './schemas/create-__file__.schema.js'
import type { Update__Name__Input } from './schemas/update-__file__.schema.js'

// In-memory store: replace it with your database
@Injectable()
export class __Name__Service {
  private readonly items = new Map<string, __Name__>()

  async create(input: Create__Name__Input): Promise<__Name__> {
    const item = { id: crypto.randomUUID(), ...input }
    this.items.set(item.id, item)
    return item
  }

  async findAll(): Promise<__Name__[]> {
    return [...this.items.values()]
  }

  async findOne(id: string): Promise<__Name__> {
    const item = this.items.get(id)
    if (!item) throw new NotFoundException(`__Name__ ${id} not found`)
    return item
  }

  async update(id: string, input: Update__Name__Input): Promise<__Name__> {
    const item = { ...(await this.findOne(id)), ...input }
    this.items.set(id, item)
    return item
  }

  async remove(id: string): Promise<void> {
    await this.findOne(id)
    this.items.delete(id)
  }
}
