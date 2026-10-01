"""Unpaid public tool-schema equivalence and actual actor/capture boundary tests."""
import copy
import hashlib
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts.clbench_schema_projection import (SchemaProjectionError,
    SchemaProjectionTransport, project_schema, wrap_system)

SOURCE = Path('/private/tmp/twice-clbench-source')


class ProjectionTests(unittest.TestCase):
    def test_schema_positions_only_and_no_mutation(self):
        schema = {'type': 'object', 'properties': {'const': {'const': 'x'},
                  'enum': {'default': {'const': 'ordinary-data'}}},
                  'default': {'const': 'unchanged'}, 'examples': [{'const': 7}],
                  'enum': [{'const': 9}], '$defs': {'X': {'const': 100}},
                  'anyOf': [{'properties': {'x': {'const': 'a'}}}],
                  'items': {'const': 'item'}, 'additionalProperties': False,
                  'required': ['const'], 'description': 'const', 'maximum': 10}
        old = copy.deepcopy(schema)
        projected = project_schema(schema)
        self.assertEqual(schema, old)
        self.assertEqual(projected['properties']['const'], {'enum': ['x']})
        self.assertEqual(projected['$defs']['X'], {'enum': [100]})
        self.assertEqual(projected['items'], {'enum': ['item']})
        for key in ('default', 'examples', 'enum', 'required', 'description', 'maximum'):
            self.assertEqual(projected[key], schema[key])
        self.assertEqual(projected, project_schema(projected))

    def test_fail_closed_const_types_and_conflicting_enum(self):
        for value in (True, False, None, {}, [], float('nan'), float('inf')):
            with self.subTest(value=value), self.assertRaises(SchemaProjectionError):
                project_schema({'const': value})
        for schema in ({'const': 'x', 'enum': ['y']}, {'const': 1, 'enum': [True]}):
            with self.assertRaises(SchemaProjectionError):
                project_schema(schema)
        self.assertEqual(project_schema({'const': 1, 'enum': [1.0, 2]}), {'enum': [1]})

    def test_all_applicator_positions_and_annotation_data(self):
        schema = {'not': {'const': 'x'}, 'if': {'const': 'y'}, 'then': {'const': 'z'},
            'else': {'const': 3}, 'contains': {'const': 1},
            'allOf': [{'const': 'a'}], 'oneOf': [{'const': 'b'}],
            'prefixItems': [{'const': 'c'}], 'dependentSchemas': {'x': {'const': 'd'}},
            'dependencies': {'x': ['const'], 'y': {'const': 'e'}},
            'patternProperties': {'const': {'const': 'f'}},
            'unevaluatedProperties': {'const': 'g'}, 'unevaluatedItems': {'const': 'h'},
            'propertyNames': {'const': 'i'}, 'additionalItems': {'const': 'j'}}
        projected = project_schema(schema)
        self.assertEqual(projected['not'], {'enum': ['x']})
        self.assertEqual(projected['dependencies']['x'], ['const'])
        self.assertEqual(projected['dependencies']['y'], {'enum': ['e']})
        self.assertEqual(projected['dependentSchemas']['x'], {'enum': ['d']})
        self.assertEqual(projected['prefixItems'], [{'enum': ['c']}])

    def test_transport_preserves_errors_and_has_no_retry(self):
        class Delegate:
            count = 0
            def generate(self, body):
                self.count += 1
                raise RuntimeError('TEST ONLY failure')
        delegate = Delegate()
        transport = SchemaProjectionTransport(delegate)
        body = {'generationConfig': {'responseJsonSchema': {'const': 'x'}},
                'contents': [{'text': 'TEST ONLY'}]}
        old = copy.deepcopy(body)
        with self.assertRaisesRegex(RuntimeError, 'TEST ONLY failure'):
            transport.generate(body)
        self.assertEqual(delegate.count, 1)
        self.assertEqual(body, old)
        self.assertEqual(len(transport.projection_records), 1)


@unittest.skipUnless(SOURCE.exists(), 'actual pinned native source required')
class NativeProjectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.update(HF_HUB_OFFLINE='1', LITELLM_LOCAL_MODEL_COST_MAP='True')
        sys.path.insert(0, str(SOURCE))
        with patch.object(socket.socket, 'connect', side_effect=AssertionError('network denied')):
            from src.tasks.cohort_studies.tool_schemas import ToolCallResponse
            from scripts.clbench_vertex import make_system_class
            from src.interface import Query
            from jsonschema import Draft202012Validator
            cls.Native, cls.Query = ToolCallResponse, Query
            cls.System = make_system_class(SOURCE)
            cls.Validator = Draft202012Validator

    def fixtures(self):
        expression = "CASE WHEN 1=1 THEN 'synthetic' ELSE 'other' END"
        return [{'tool': 'get_database_metadata'}, {'tool': 'get_data_summary'},
                {'tool': 'query_sql', 'sql': 'SELECT 1'},
                {'tool': 'estimate_survival_by_group', 'group_expression': expression},
                {'tool': 'predict_cohort_survival', 'group_expression': expression},
                {'tool': 'submit_cohort_report'}]

    def test_actual_union_equivalence_all_branches_missingargs_and_defaults(self):
        native = self.Native.model_json_schema()
        projected = project_schema(native)
        a, b = self.Validator(native), self.Validator(projected)
        self.assertEqual(native['properties']['tool_call'], projected['properties']['tool_call'])
        for name, schema in native['$defs'].items():
            self.assertEqual(schema.get('required'), projected['$defs'][name].get('required'))
        fixtures = self.fixtures()
        for action in fixtures:
            value = {'thought': '', 'tool_call': action}
            with self.subTest(tool=action['tool']):
                self.assertTrue(a.is_valid(value))
                self.assertTrue(b.is_valid(value))
                self.assertEqual(self.Native.model_validate(value).tool_call.tool, action['tool'])
        for tool in ('query_sql', 'estimate_survival_by_group', 'predict_cohort_survival', 'UNKNOWN'):
            value = {'thought': '', 'tool_call': {'tool': tool}}
            self.assertFalse(a.is_valid(value))
            self.assertFalse(b.is_valid(value))
            with self.assertRaises(Exception):
                self.Native.model_validate(value)
        omitted = {'thought': '', 'tool_call': {}}
        self.assertTrue(a.is_valid(omitted))
        self.assertTrue(b.is_valid(omitted))
        self.assertEqual(self.Native.model_validate(omitted).tool_call.tool, 'get_database_metadata')
        for action in fixtures:
            for other in fixtures:
                value = {'thought': '', 'tool_call': dict(other, tool=action['tool'])}
                self.assertEqual(a.is_valid(value), b.is_valid(value))

    def test_actual_flat_submission_schema_is_unchanged(self):
        from src.tasks.cohort_studies.tool_schemas import build_submission_schema
        native = build_submission_schema().model_json_schema()
        self.assertEqual(len(native['required']), 108)
        self.assertEqual(project_schema(native), native)

    def test_actual_actor_projected_before_capture_delegate_ledger_native_validation(self):
        from scripts.clbench_vertex import InvalidActorAction
        for action in self.fixtures() + [{'tool': 'predict_cohort_survival'}]:
            with self.subTest(tool=action['tool']), tempfile.TemporaryDirectory() as tmp:
                class Delegate:
                    def __init__(self):
                        self.requests = []
                    def generate(self, body):
                        self.requests.append(copy.deepcopy(body))
                        return {'candidates': [{'finishReason': 'STOP', 'content': {'parts': [
                            {'text': json.dumps({'thought': '', 'tool_call': action})}]}}],
                            'usageMetadata': {'promptTokenCount': 9, 'candidatesTokenCount': 3,
                                              'totalTokenCount': 12}, 'modelVersion': 'TEST_ONLY'}
                    def audit(self):
                        return {'payload_sha256': [hashlib.sha256(json.dumps(body,
                            sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()
                            for body in self.requests]}
                delegate = Delegate()
                obj = self.System(project='TEST_ONLY', model='TEST_ONLY',
                    environment_lineage='TEST_ONLY', output_dir=Path(tmp)/'system',
                    transport=delegate, arm='none')
                obj.reset()
                before = obj.snapshot()
                wrap_system(obj, capture_dir=Path(tmp)/'captures')
                query = self.Query(prompt='TEST ONLY schema probe', response_schema=self.Native,
                    instance_id='TEST_ONLY:1', instance_index=0, metadata={'hidden': 'DO_NOT_COPY'})
                with patch.object(socket.socket, 'connect', side_effect=AssertionError('network denied')):
                    if len(action) == 1 and action['tool'] == 'predict_cohort_survival':
                        with self.assertRaises(InvalidActorAction):
                            obj.respond(query)
                    else:
                        response = obj.respond(query)
                        self.assertEqual(response.action.tool_call.tool, action['tool'])
                self.assertIs(obj.actor_input_capture.delegate, delegate)
                self.assertEqual(len(delegate.requests), 1)
                captured = json.loads((Path(tmp)/'captures'/'request-000001.json').read_text())
                actual = delegate.requests[0]
                self.assertEqual(captured['request_body'], actual)
                self.assertEqual(actual['generationConfig']['responseJsonSchema'],
                                 project_schema(self.Native.model_json_schema()))
                sha = hashlib.sha256(json.dumps(actual, sort_keys=True, separators=(',', ':'),
                                               allow_nan=False).encode()).hexdigest()
                self.assertEqual(captured['request_body_sha256'], sha)
                self.assertEqual(delegate.audit()['payload_sha256'], [sha])
                self.assertNotIn('DO_NOT_COPY', json.dumps(captured))
                self.assertEqual(len(obj.usage_records), 1)
                self.assertEqual(obj.usage_records[0]['input_tokens'], 9)
                # none's snapshot excludes ephemeral actor history; wrapping/execution changes no store.
                self.assertEqual(obj.snapshot(), before)
                with self.assertRaises(SchemaProjectionError):
                    wrap_system(obj, capture_dir=Path(tmp)/'again')


if __name__ == '__main__':
    unittest.main()
