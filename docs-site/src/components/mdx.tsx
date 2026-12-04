import { Accordion, Accordions } from 'fumadocs-ui/components/accordion';
import { Step, Steps } from 'fumadocs-ui/components/steps';
import { Tab, Tabs } from 'fumadocs-ui/components/tabs';
import defaultMdxComponents from 'fumadocs-ui/mdx';
import {
  AudioLines,
  BookOpen,
  Bot,
  Cloud,
  Code,
  Container,
  Headphones,
  KeyRound,
  Monitor,
  Plug,
  SlidersHorizontal,
  Smartphone,
} from 'lucide-react';
import type { MDXComponents } from 'mdx/types';
import { McpTools } from './mcp-tools';

// Icons that pages use in cards.
const icons = {
  AudioLines,
  BookOpen,
  Bot,
  Cloud,
  Code,
  Container,
  Headphones,
  KeyRound,
  Monitor,
  Plug,
  SlidersHorizontal,
  Smartphone,
};

export function getMDXComponents(components?: MDXComponents) {
  return {
    ...defaultMdxComponents,
    ...icons,
    Accordion,
    Accordions,
    McpTools,
    Step,
    Steps,
    Tab,
    Tabs,
    ...components,
  } satisfies MDXComponents;
}

export const useMDXComponents = getMDXComponents;

declare global {
  type MDXProvidedComponents = ReturnType<typeof getMDXComponents>;
}
