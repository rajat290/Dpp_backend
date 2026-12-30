BEGIN;

ALTER TABLE document_links DROP CONSTRAINT document_links_check;
ALTER TABLE document_links ADD COLUMN data_request_id uuid;
ALTER TABLE document_links ADD CONSTRAINT document_links_exactly_one_parent_check
  CHECK (num_nonnulls(supplier_relationship_id, product_id, material_id, product_component_id, data_request_id) = 1);
ALTER TABLE document_links ADD CONSTRAINT document_links_request_same_workspace_fk
  FOREIGN KEY (data_request_id, workspace_id) REFERENCES data_requests(id, workspace_id) ON DELETE RESTRICT;

CREATE INDEX document_links_request_idx ON document_links(workspace_id, data_request_id) WHERE data_request_id IS NOT NULL;

COMMIT;
